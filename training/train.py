"""Обучает водителя на записях из data/ и сохраняет модель в public/models/.

--profile rules  ездит по правилам: учится у автопилота (файлы autopilot-* и model-*).
--profile mine   ездит как человек: учится только на файлах human-*, вместе с нарушениями.

rules продолжает с прошлых весов (--fresh начинает с нуля), mine каждый раз учится заново на всех твоих записях.
Строки JSON в stdout читает приложение, чтобы показать ход обучения.
"""

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import torch
from torch.nn import functional as F

from model import (
    AHEAD, CAR_SPEED, CELL, FAR_AHEAD, FAR_CELL, FAR_COLS, FAR_LAYERS, FAR_OBJECTS, FAR_ROWS, FAR_SIDE,
    GRID_COLS, GRID_ROWS, LAYERS, OBJECTS, PERSON_SPEED, SIDE, SPEED_SCALE, Driver,
)  # fmt: skip
from nrec import load
from restore import calibrate, load_weights

ROOT = Path(__file__).resolve().parent.parent
CHECKPOINTS = ROOT / "training" / "checkpoints"
FILES = {"rules": ("driver", ("autopilot-*.nrec", "model-*.nrec")), "mine": ("mine", ("human-*.nrec",))}
STEER_AHEAD = 3  # решений: 0,3 с
SPEED_AHEAD = 10  # решений: 1 с
FRAME_GAP = 3  # на сколько решений раньше снят второй кадр; то же число в src/neural/neuralDriver.ts
BEFORE_MISTAKE = 30  # решений: 3 с


def lock_or_exit(file):
    """Не даёт запустить два обучения сразу. На Windows и на остальных системах файлы запираются по-разному."""
    try:
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        raise SystemExit("Уже идёт другое обучение, дождись его: вместе они только мешают друг другу") from None


def report(message, progress):
    print(json.dumps({"message": message, "progress": round(progress, 3)}, ensure_ascii=False), flush=True)


def targets(columns, source):
    """Правильные ответы [руль, скорость], причины торможения и маска годных строк."""
    rows = len(columns["nav"])
    if source != "human":
        expert = columns["expert"]
        return expert[:, :2].copy(), expert[:, 2:5].copy(), np.ones(rows, bool)

    # Человек жмёт клавиши рывками, поэтому берём, куда машина на самом деле повернула и разогналась чуть позже.
    steer, speed = columns["motion"].T
    episode, mistakes = columns["episode"][:, 0], columns["mistakes"][:, 0]
    out, ok = np.zeros((rows, 2), np.float32), np.ones(rows, bool)
    for i in range(rows):
        j = min(i + SPEED_AHEAD, rows - 1)
        ok[i] = i + SPEED_AHEAD < rows and episode[j] == episode[i]
        out[i] = steer[i : i + STEER_AHEAD + 1].mean(), max(speed[j], 0)
        # Стиль и нарушения копируем, но аварии и наезды на людей нет: выбрасываем секунды до них и сразу после.
        k = min(i + BEFORE_MISTAKE, rows - 1)
        if episode[k] == episode[i] and mistakes[k] > mistakes[max(i - SPEED_AHEAD, 0)]:
            ok[i] = False
    return out, np.full((rows, 3), np.nan, np.float32), ok


# Вид сверху дорого считать, поэтому на шаг берём не больше стольких примеров с ним.
VIEWS_PER_BATCH = 96
# Строк под машины в списке; то же число CAR_SLOTS в src/sensors/objects.ts.
MAX_CARS = 96
# Дольше одна эпоха не идёт, сколько бы записей ни накопилось.
MAX_STEPS = 500


# Поля строки со списком машин и людей; те же числа в src/sensors/objects.ts.
CAR_FIELDS, PERSON_FIELDS = 6, 5
# Клетки, в которых сеть отвечает про машины и людей: строк, столбцов, размер, сколько впереди и сбоку.
NEAR = (GRID_ROWS // 2, GRID_COLS // 2, CELL * 2, AHEAD, SIDE)
FAR = (FAR_ROWS // 2, FAR_COLS // 2, FAR_CELL * 2, FAR_AHEAD, FAR_SIDE)


def pack(things, inside):
    """Оставляет в списках только подходящие строки и убирает пустые: по клеткам каждая строка раскладывается дорого."""
    keep = ~torch.isnan(things[:, :, 0]) & inside
    order = torch.argsort(keep.int(), dim=1, descending=True, stable=True)[:, : max(int(keep.sum(1).max()), 1)]
    things = torch.where(keep[:, :, None], things, torch.nan)
    return things.gather(1, order[:, :, None].expand(-1, -1, things.shape[2]))


def draw_cars(cars, moving, device, grid=FAR):
    """То же, что draw_objects, но только машины и по дальним клеткам."""
    rows, cols, cell, ahead, side = grid
    f = (ahead - (torch.arange(rows, device=device) + 0.5) * cell).view(1, 1, -1, 1)
    r = ((torch.arange(cols, device=device) + 0.5) * cell - side).view(1, 1, 1, -1)
    cars = pack(cars, cars[:, :, 1].abs() < side + 1)
    there = ~torch.isnan(cars[:, :, 0])
    cars = torch.nan_to_num(cars, nan=1e4)
    df, dr, hidden = cars[:, :, 0, None, None] - f, cars[:, :, 1, None, None] - r, cars[:, :, -1] > 0.5
    # Вдоль дороги место вдали угадать труднее, чем поперёк, поэтому пятно вытянуто.
    spread = (df / (1.3 + f.abs() / 60)) ** 2 + (dr / 1.3) ** 2
    home = ((df.abs() <= cell / 2) & (dr.abs() <= cell / 2)).float()
    heat = torch.maximum(torch.exp(-spread / 2), home)
    shown = (there & ~hidden)[:, :, None, None]
    truth = torch.zeros(len(cars), FAR_OBJECTS, rows, cols, device=device)
    fit = torch.zeros_like(truth)
    truth[:, 0] = (heat * shown).amax(1)
    secret = (heat * (there & hidden)[:, :, None, None]).amax(1)
    asked = ((secret < 0.2) | (truth[:, 0] > secret)).float()
    nearest = torch.where(shown, spread, torch.inf).argmin(1, keepdim=True)
    pick = lambda v: v.expand_as(heat).gather(1, nearest)[:, 0]
    weight = pick(heat) * shown.expand_as(heat).gather(1, nearest)[:, 0]
    weight = weight * (weight > 0.3)
    field = lambda k: pick(cars[:, :, k, None, None])
    values = [pick(df), pick(dr), field(2).cos(), field(2).sin(), field(3) / CAR_SPEED, field(4) / CAR_SPEED]
    for k, v in enumerate(values, 1):
        truth[:, k] = v * (weight > 0)
        # Метр вдоль дороги вдали простительнее.
        fit[:, k] = weight * (moving.view(-1, 1, 1) if k > 4 else 1) / (1 + f[:, 0].abs() / 40 if k in (1, 5) else 1)
    return truth, asked, fit


def far_loss(guess, truth, asked, fit):
    p, heat = guess[:, 0].sigmoid(), truth[:, 0]
    center = (heat > 0.999).float()
    hit = -F.logsigmoid(guess[:, 0]) * (1 - p) ** 2 * center
    miss = -F.logsigmoid(-guess[:, 0]) * p**2 * (1 - heat) ** 4 * (1 - center)
    off = F.smooth_l1_loss(guess[:, 1:], truth[:, 1:], beta=0.2, reduction="none") * fit[:, 1:]
    return ((hit + miss) * asked).sum() / center.sum().clamp(min=1) + off.sum() / fit[:, 2].sum().clamp(min=1)


def score_far(guess, truth, asked):
    """Сколько машин найдено по дальности (сзади, до 30, 60, 90 и 120 м), сколько названо и сколько из них верно."""
    p = guess[:, 0].sigmoid()
    peak = (p == F.max_pool2d(p.unsqueeze(1), 3, 1, 1)[:, 0]) & (p > 0.42) & (asked > 0)
    real = truth[:, 0] > 0.999
    near = lambda m: F.max_pool2d(m.float().unsqueeze(1), (5, 3), 1, (2, 1))[:, 0] > 0
    f = FAR_AHEAD - (torch.arange(FAR[0], device=p.device) + 0.5) * FAR[2]
    out = [torch.stack([(peak & near(real)).sum(), peak.sum()])]
    for a, b in ((-50, -4), (-4, 30), (30, 60), (60, 90), (90, 120)):
        rows = (f >= a) & (f < b)
        out.append(torch.stack([(real & near(peak))[:, rows].sum(), real[:, rows].sum()]))
    return torch.cat(out).float()


def draw_objects(cars, people, moving, device):
    """Списки машин и людей -> правильный ответ по клеткам, сетка весов для центров и для сдвигов.

    moving: False у отдельных снимков: по одному кадру скорость не понять, и её там не спрашиваем.
    """
    rows, cols, cell, ahead, side = NEAR
    f = (ahead - (torch.arange(rows, device=device) + 0.5) * cell).view(1, 1, -1, 1)
    r = ((torch.arange(cols, device=device) + 0.5) * cell - side).view(1, 1, 1, -1)
    n = len(cars)
    # Список машин общий с дальней сеткой, здесь нужны только близкие.
    behind = rows * cell - ahead
    cars = pack(cars, (cars[:, :, 0] < ahead + 3) & (cars[:, :, 0] > -behind - 3) & (cars[:, :, 1].abs() < side + 3))
    people = pack(people, torch.ones_like(people[:, :, 0], dtype=torch.bool))
    truth = torch.zeros(n, OBJECTS, rows, cols, device=device)
    asked = torch.ones(n, 2, rows, cols, device=device)
    fit = torch.zeros(n, OBJECTS, rows, cols, device=device)
    for kind, (things, sigma) in enumerate(((cars, 1.0), (people, 0.7))):
        there = ~torch.isnan(things[:, :, 0])
        things = torch.nan_to_num(things, nan=1e4)
        x, y, hidden = things[:, :, 0, None, None], things[:, :, 1, None, None], things[:, :, -1] > 0.5
        df, dr = x - f, y - r
        far = df**2 + dr**2
        # Клетка, где центр на самом деле лежит, всегда получает единицу, остальные меньше.
        home = ((df.abs() <= cell / 2) & (dr.abs() <= cell / 2)).float()
        heat = torch.maximum(torch.exp(-far / (2 * sigma**2)), home)
        shown = (there & ~hidden)[:, :, None, None]
        truth[:, kind] = (heat * shown).amax(1)
        # Закрытых от нас не требуем видеть, но и не ругаем, если сеть о них догадалась.
        secret = (heat * (there & hidden)[:, :, None, None]).amax(1)
        asked[:, kind] = ((secret < 0.2) | (truth[:, kind] > secret)).float()
        # Каждая клетка отвечает за ближайший к ней предмет.
        nearest = torch.where(shown, far, torch.inf).argmin(1, keepdim=True)
        weight = heat.gather(1, nearest)[:, 0] * shown.expand_as(heat).gather(1, nearest)[:, 0]
        # Вдали метр ошибки простительнее, чем вблизи.
        weight = weight * (weight > 0.3) / (1 + f[:, 0].abs() / 25)
        pick = lambda v: v.expand_as(heat).gather(1, nearest)[:, 0]
        field = lambda k: pick(things[:, :, k, None, None])
        if kind == 0:
            values = [pick(df), pick(dr), field(2).cos(), field(2).sin(), field(3) / CAR_SPEED, field(4) / CAR_SPEED]
            first, speeds = 2, (4, 5)
        else:
            values = [pick(df), pick(dr), field(2) / PERSON_SPEED, field(3) / PERSON_SPEED]
            first, speeds = 8, (2, 3)
        for k, v in enumerate(values):
            truth[:, first + k] = v * (weight > 0)
            fit[:, first + k] = weight * (moving.view(-1, 1, 1) if k in speeds else 1)
    return truth, asked, fit


def object_loss(guess, truth, asked, fit):
    """Центры учатся как в CenterNet: трудные клетки весят больше, клетки рядом с центром почти не штрафуются."""
    total = 0
    for kind, weight in ((0, 1.0), (1, 1.3)):
        logit, heat = guess[:, kind], truth[:, kind]
        p = logit.sigmoid()
        center = (heat > 0.999).float()
        hit = -F.logsigmoid(logit) * (1 - p) ** 2 * center
        miss = -F.logsigmoid(-logit) * p**2 * (1 - heat) ** 4 * (1 - center)
        total = total + weight * ((hit + miss) * asked[:, kind]).sum() / center.sum().clamp(min=1)
    off = F.smooth_l1_loss(guess[:, 2:], truth[:, 2:], beta=0.2, reduction="none") * fit[:, 2:]
    cars, people = off[:, :6].sum() / fit[:, 2].sum().clamp(min=1), off[:, 6:].sum() / fit[:, 8].sum().clamp(min=1)
    return total + cars + people


def score_objects(guess, truth, asked):
    """Для отчёта: сколько центров верно найдено, сколько названо, сколько есть и суммарный промах в метрах."""
    out = []
    for kind, (first, reach) in enumerate(((2, 2), (8, 1))):
        p = guess[:, kind].sigmoid()
        peak = (p == F.max_pool2d(p.unsqueeze(1), 3, 1, 1)[:, 0]) & (p > 0.4) & (asked[:, kind] > 0)
        real = truth[:, kind] > 0.999
        near = lambda m: F.max_pool2d(m.float().unsqueeze(1), 2 * reach + 1, 1, reach)[:, 0] > 0
        both = peak & (truth[:, kind] > 0.3)
        miss = (guess[:, first : first + 2] - truth[:, first : first + 2]).square().sum(1).sqrt()
        out.append(torch.stack([(peak & near(real)).sum(), peak.sum(), (real & near(peak)).sum(), real.sum(), (miss * both).sum(), both.sum()]))
    return torch.stack(out).float()


class Data:
    def __init__(self, files):
        self.frames, nav, y, reasons, index, weight, before = [], [], [], [], [], [], []
        lights, seen, drives, styles, lanes, speeds, cars, people, moving = [], [], [], [], [], [], [], [], []
        self.specs, self.cameras, self.distant = None, None, []
        loaded = [load(path) for path in files]
        shape = lambda header: [(f["name"], f["height"], f["width"]) for f in header["frames"] if f.get("channels", 3) == 3]
        # Кадры самых подробных записей. В старых задняя камера и середина кадра вдвое мельче, их растягиваем при чтении.
        if loaded:
            self.specs = max((shape(header) for *_, header in loaded), key=lambda s: sum(h * w for _, h, w in s))
        self.stretch, self.near_at = [], []
        for number, path in enumerate(files):
            columns, frames, header = loaded[number]
            source = header["meta"]["source"]
            specs = shape(header)
            times = [h // k if h % k == 0 and h // k == w // m else 0 for (_, h, w), (_, k, m) in zip(self.specs, specs)]
            if [s[0] for s in specs] != [s[0] for s in self.specs] or 0 in times:
                raise SystemExit(f"{path.name}: другой размер кадров, удали старые записи")
            self.stretch.append(times)
            names = [f["name"] for f in header["frames"]]
            self.near_at.append(sum(h * w * 3 for _, h, w in specs))
            # Старые записи и езда человека без вида сверху: по ним учится только вождение.
            has_view = len(header["meta"].get("layers", [])) == LAYERS and len(header["frames"]) > len(specs)
            has_far = has_view and "far_eye" in names
            self.distant.append(np.full(len(frames), has_far))
            seen.append(np.full(len(frames), has_view))
            # В старых записях машин в списке меньше, лишние строки пустые.
            listed = columns["cars"].reshape(len(frames), -1, CAR_FIELDS)
            cars.append(np.pad(listed, ((0, 0), (0, MAX_CARS - listed.shape[1]), (0, 0)), constant_values=np.nan))
            people.append(columns["people"].reshape(len(frames), -1, PERSON_FIELDS))
            moving.append(columns["episode"][:, 0] >= 0)
            lights.append(columns["light"][:, 0] if "light" in columns else np.full(len(frames), -1))
            # 0 у манёвров парковки: они учат только зрение.
            drives.append(columns["drives"][:, 0].copy() if "drives" in columns else np.ones(len(frames), np.float32))
            # Записи до появления стилей: спокойная езда. На шоссе машина тогда рулила иначе, и там они учат только зрение.
            styles.append(columns["style"] if "style" in columns else np.zeros((len(frames), 3), np.float32))
            speeds.append(columns["motion"][:, 1])
            # Раньше учитель выбирал полосу и по машинам, которых сеть не видит. Такие записи (столбцы lane и change) выбору полосы не учат.
            lanes.append(columns["shift"][:, 0] if "shift" in columns else np.full(len(frames), -1))
            if "style" not in columns and source != "human":
                drives[-1][columns["motion"][:, 1] > 11.5] = 0
            if has_view and (self.cameras is None or has_far):
                self.cameras = header["meta"]["cameras"]
            t, r, ok = targets(columns, source)
            self.frames.append(frames)
            nav.append(columns["nav"])
            y.append(t)
            reasons.append(r)
            # Номер строки со вторым кадром; в начале поездки это тот же кадр.
            row, episode = np.arange(len(t)), columns["episode"][:, 0]
            earlier = np.maximum(row - FRAME_GAP, 0)
            before.append(np.where(episode[earlier] == episode, earlier, row))
            index.append(np.stack([np.full(len(t), number), np.arange(len(t))], 1))
            # Редкие и важные моменты показываем чаще: повороты, пешеходов, езду человека.
            w = 1 + 1.5 * (np.abs(t[:, 0]) > 0.15) + 10 * (np.nan_to_num(r[:, 2]) > 0) + (np.nan_to_num(r[:, 0]) > 0)
            w *= np.where((source == "human") & (t[:, 1] < 0.3) & (columns["motion"][:, 1] < 0.3), 0.2, 1)
            # Моменты, когда полосу пора менять, редки.
            w = w + 3 * ((lanes[-1] >= 0) & (lanes[-1] != 0.5))
            # На автобане торможение за медленной машиной редкое, а пропустить его нельзя.
            w = w + 2 * ((speeds[-1] > 28) & (np.nan_to_num(r[:, 1]) > 0))
            w = np.where(drives[-1] > 0, w, 0.6)
            # Отдельные снимки (номер поездки меньше нуля) все разные, поэтому полезнее соседних кадров поездки.
            w = np.where(episode < 0, 3, w)
            if has_view:
                # Парковочные места редки, кадры с ними показываем вдвое чаще.
                w = w * np.where((np.asarray(frames[:, self.near_at[-1] : self.near_at[-1] + GRID_ROWS * GRID_COLS]) & 16).any(1), 2, 1)
            # Новые записи важнее: в старых нет парковок.
            weight.append(w * ok * (1 if has_view or source == "human" else 0.4))
        self.nav, self.y, self.reasons = (np.concatenate(a).astype(np.float32) for a in (nav, y, reasons))
        self.index, self.weight, self.before = (np.concatenate(a) for a in (index, weight, before))
        self.light, self.seen = np.concatenate(lights).astype(np.int64), np.concatenate(seen)
        self.distant = np.concatenate(self.distant)
        self.drives = np.concatenate(drives).astype(np.float32)
        self.speed = np.concatenate(speeds).astype(np.float32)
        self.style = np.concatenate(styles).astype(np.float32)
        self.lane = np.concatenate(lanes).astype(np.float32)
        self.cars, self.people, self.moving = np.concatenate(cars), np.concatenate(people), np.concatenate(moving)

    def read(self, rows):
        """Читает строки с диска. Работает в отдельном потоке, пока видеокарта считает прошлый шаг."""
        rows = np.sort(rows)
        images = np.stack([self.images(f, i) for f, i in self.index[rows]])
        _, h, w = self.specs[0]
        before = np.stack([self.frames[f][i, : h * w * 3] for f, i in zip(self.index[rows, 0], self.before[rows])])
        shown = np.flatnonzero(self.seen[rows])
        # Равномерно по всем файлам: строки отсортированы.
        if len(shown) > VIEWS_PER_BATCH:
            shown = shown[np.linspace(0, len(shown) - 1, VIEWS_PER_BATCH).astype(int)]
        grid = np.zeros((len(shown), GRID_ROWS * GRID_COLS), np.uint8)
        wide = np.zeros((len(shown), FAR_ROWS * FAR_COLS), np.uint8)
        for n, row in enumerate(rows[shown]):
            f, i = self.index[row]
            start = self.near_at[f]
            grid[n] = self.frames[f][i, start : start + grid.shape[1]]
            if self.distant[row]:
                wide[n] = self.frames[f][i, start + grid.shape[1] :]
        answers = {"y": self.y[rows], "reasons": self.reasons[rows], "light": self.light[rows], "shown": shown}
        answers["drives"], answers["style"], answers["lane"] = self.drives[rows], self.style[rows], self.lane[rows]
        answers["speed"] = self.speed[rows]
        answers["grid"] = grid.reshape(-1, GRID_ROWS, GRID_COLS)
        answers["wide"], answers["distant"] = wide.reshape(-1, FAR_ROWS, FAR_COLS), self.distant[rows[shown]]
        for name in ("cars", "people", "moving"):
            answers[name] = getattr(self, name)[rows[shown]].astype(np.float32)
        return images, before, self.nav[rows], answers

    def images(self, f, i):
        """Кадры одной строки. Мелкие кадры старых записей растягиваются: сеть их всё равно сожмёт обратно."""
        row = self.frames[f][i, : self.near_at[f]]
        if max(self.stretch[f]) == 1:
            return row
        out, k = [], 0
        for (_, h, w), t in zip(self.specs, self.stretch[f]):
            size = h * w * 3 // (t * t)
            image = row[k : k + size].reshape(h // t, w // t, 3)
            out.append(image.repeat(t, 0).repeat(t, 1).reshape(-1))
            k += size
        return np.concatenate(out)

    def batch(self, raw, device):
        images, before, nav, answers = raw
        images = torch.from_numpy(images).to(device)
        views, k = [], 0
        for _, h, w in self.specs:
            views.append(images[:, k : k + h * w * 3].view(-1, h, w, 3))
            k += h * w * 3
        _, h, w = self.specs[0]
        views.append(torch.from_numpy(before).to(device).view(-1, h, w, 3))
        return views, torch.from_numpy(nav).to(device), {k: torch.from_numpy(v).to(device) for k, v in answers.items()}


def augment(views, nav):
    """Меняет яркость и контраст и портит GPS, чтобы сеть не цеплялась за точные значения."""
    n = len(nav)
    gain = 0.8 + 0.4 * torch.rand(n, 1, 1, 1, device=nav.device)
    shift = 40 * torch.rand(n, 1, 1, 1, device=nav.device) - 20
    views = [(v.float() * gain + shift).clamp(0, 255) for v in views]
    nav = nav.clone()
    nav[:, 0] += 0.02 * torch.randn(n, device=nav.device)
    # Иногда прячем скорость, иначе сеть просто повторяет её: стою, значит стою дальше.
    nav[:, 0] *= torch.rand(n, device=nav.device) > 0.2
    nav[:, 4] += 0.03 * torch.randn(n, device=nav.device)
    return views, nav


def layers(grid, count=LAYERS):
    """Биты клетки -> отдельные слои."""
    return torch.stack([(grid.int() >> k) & 1 for k in range(count)], 1).float()


def losses(model, views, nav, answers):
    images, seen, beyond = model.see(*views)
    out, reasons, light, lane = model.think(images, nav, seen, beyond, answers["style"])
    y = answers["y"]
    drives = answers["drives"]
    share = drives / drives.sum().clamp(min=1)
    # Одна и та же ошибка руля на скорости уводит вбок гораздо дальше, поэтому и стоит дороже.
    scale = 1 + (answers["speed"] / 10) ** 2 / (1 + answers["speed"] ** 2 / 1560)  # знаменатель это understeer() из vehicle.ts
    steer = (F.smooth_l1_loss(out[:, 0] * scale, y[:, 0] * scale, beta=0.05, reduction="none") * share).sum()
    speed = (F.smooth_l1_loss(out[:, 1], y[:, 1] / SPEED_SCALE, beta=0.1, reduction="none") * share).sum()
    known = ~torch.isnan(answers["reasons"])
    why = F.binary_cross_entropy_with_logits(reasons, torch.nan_to_num(answers["reasons"]), reduction="none")
    total = 2 * steer + speed + 0.15 * (why * known * drives.unsqueeze(1)).mean()
    error = (out - y / torch.tensor([1, SPEED_SCALE], device=y.device)).abs()[drives > 0]

    asked = (answers["lane"] >= 0).float()
    choice = F.binary_cross_entropy_with_logits(lane, answers["lane"].clamp(min=0), reduction="none")
    total = total + 0.3 * (choice * asked).sum() / asked.sum().clamp(min=1)
    right = torch.stack([(((lane.sigmoid() - answers["lane"]).abs() < 0.25) * asked).sum(), asked.sum()])

    lit = (answers["light"] >= 0).float()
    signal = F.cross_entropy(light, answers["light"].clamp(min=0), reduction="none")
    total = total + 0.1 * (signal * lit).sum() / lit.sum().clamp(min=1)

    shown, overlap, found, spotted = answers["shown"], None, None, None
    if len(shown):
        drawn = model.birds_eye.fine(seen[shown])
        truth = layers(answers["grid"])
        # Людей и машин в кадре мало, поэтому их клетки весят больше.
        heavy = torch.tensor([1, 3, 4, 12, 6, 15, 15, 15], device=y.device).view(1, -1, 1, 1)
        total = total + 0.5 * F.binary_cross_entropy_with_logits(drawn, truth, pos_weight=heavy)
        things = model.birds_eye.things(seen[shown], answers.get("pace", nav)[shown])
        real = draw_objects(answers["cars"], answers["people"], answers["moving"], y.device)
        total = total + 0.25 * object_loss(things, *real)
        if not model.training:
            found = score_objects(things, *real[:2])
        distant = answers["distant"]
        if distant.any():
            picked = shown[distant]
            drawn_far, wide = model.far_sight.ground(beyond[picked]), layers(answers["wide"][distant], FAR_LAYERS)
            total = total + 0.5 * F.binary_cross_entropy_with_logits(drawn_far, wide, pos_weight=heavy[:, :FAR_LAYERS])
            cars = model.far_sight.things(beyond[picked], answers.get("pace", nav)[picked])
            real_far = draw_cars(answers["cars"][distant], answers["moving"][distant], y.device)
            total = total + 0.35 * far_loss(cars, *real_far)
            if not model.training:
                both = (drawn_far > 0).float()
                match = torch.stack([(both * wide).sum((0, 2, 3)), torch.maximum(both, wide).sum((0, 2, 3))], 1).flatten()
                spotted = torch.cat([score_far(cars, *real_far[:2]), match])
        guess = (drawn > 0).float()
        overlap = torch.stack([(guess * truth).sum((0, 2, 3)), torch.maximum(guess, truth).sum((0, 2, 3))])
    return total, error, overlap, right, found, spotted


def export(model, specs, nav_size, path, can_show):
    specs = [*specs, ("front_before", *specs[0][1:])]
    path.parent.mkdir(parents=True, exist_ok=True)
    example = [torch.zeros(1, h, w, 3, dtype=torch.uint8) for _, h, w in specs] + [torch.zeros(1, nav_size), torch.zeros(1, 3)]
    # Через временный файл: приложение не должно прочитать модель наполовину.
    partial = path.with_suffix(".tmp")
    names = [s[0] for s in specs] + ["nav", "style"]
    torch.onnx.export(
        model.cpu().eval(), tuple(example), str(partial), input_names=names, output_names=["control", "birds_eye", "light", "lane", "objects", "far_view", "far_objects"],
        opset_version=17, dynamo=False,
    )  # fmt: skip
    if not can_show:
        # Зрению учить было не на чем: пусть приложение честно скажет, что показать нечего.
        import onnx

        graph = onnx.load(partial)
        del graph.graph.output[1:]
        onnx.save(graph, partial)
    os.replace(partial, path)


def borrow_vision(model, device):
    """Берёт у модели по правилам зрение и замораживает его: решения учатся с нуля, а видит сеть то же самое."""
    source = CHECKPOINTS / "driver.pt"
    if not source.exists():
        return False
    weights = torch.load(source, map_location=device)
    vision = {k: v for k, v in weights.items() if k.startswith((*Driver.VISION, "front_high.", "side_high.", "far_high.", "light."))}
    try:
        missing = model.load_state_dict(vision, strict=False).missing_keys
    except RuntimeError:
        return False
    if any(k.startswith(Driver.VISION) for k in missing):
        return False
    for name, p in model.named_parameters():
        p.requires_grad = not name.startswith(Driver.VISION)
    return True


def train_mode(model):
    """Замороженные части остаются в режиме проверки, иначе их статистика уплывёт."""
    model.train()
    for part in (model.front_low, model.side_low, model.far_low, model.birds_eye, model.far_sight):
        if not next(part.parameters()).requires_grad:
            part.eval()


def main():
    # Приложение читает вывод как UTF-8, а Windows по умолчанию пишет в своей кодировке.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", choices=FILES, default="rules")
    parser.add_argument("--data", type=Path, default=ROOT / "data")
    parser.add_argument("--out", type=Path, default=ROOT / "public" / "models")
    parser.add_argument("--epochs", type=int, help="по умолчанию 8 с нуля и 4 при продолжении")
    parser.add_argument("--batch", type=int, default=128)
    parser.add_argument("--fresh", action="store_true")
    parser.add_argument("--focus-minutes", type=float, help="записи моложе стольких минут показывать чаще")
    parser.add_argument("--focus-share", type=float, default=0.5, help="какую долю примеров брать из свежих записей")
    args = parser.parse_args()

    mine = args.profile == "mine"
    name, patterns = FILES[args.profile]
    weights_path = CHECKPOINTS / f"{name}.pt"
    files = sorted(f for p in patterns for f in args.data.glob(p))
    if not files:
        raise SystemExit("Нет твоих записей" if mine else "Нет данных автопилота")
    CHECKPOINTS.mkdir(parents=True, exist_ok=True)
    lock = (CHECKPOINTS / ".lock").open("w")
    lock_or_exit(lock)
    torch.manual_seed(0)
    rng = np.random.default_rng(0)
    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"

    data = Data(files)
    # Проверяем на цельных кусках: соседние кадры почти одинаковы и дали бы ложную точность.
    piece = int(np.clip(len(data.nav) // 40, 20, 200))
    held_out = (np.arange(len(data.nav)) // piece) % 10 == 9
    good = data.weight > 0
    train, check = np.flatnonzero(good & ~held_out), np.flatnonzero(good & held_out)
    if len(train) < 1000:
        raise SystemExit(f"Мало данных: годных {len(train) / 600:.1f} мин, нужно хотя бы пара минут езды")
    weight = data.weight[train].astype(np.float64)
    if args.focus_minutes:
        # Короткое доучивание: часть примеров из свежих записей, остальное из старых, чтобы старое не забылось.
        fresh_files = np.array([time.time() - f.stat().st_mtime < args.focus_minutes * 60 for f in files])
        recent = fresh_files[data.index[train, 0]]
        if recent.any() and (~recent).any():
            weight[recent] *= weight[~recent].sum() / weight[recent].sum() * args.focus_share / (1 - args.focus_share)
        report(f"Свежих записей: {fresh_files.sum()} из {len(files)}", 0)
    p = weight / weight.sum()

    model = Driver(data.nav.shape[1], data.cameras).to(device)
    can_show = data.cameras is not None
    resumed = weights_path.exists() and not args.fresh and not mine
    if mine:
        can_show = borrow_vision(model, device)
        if not can_show:
            report("Модели по правилам нет, учу зрение с нуля", 0)
    if resumed:
        # Чего в прошлой сети не было или что изменило размер, учится с нуля, остальное продолжается.
        saved, fresh = torch.load(weights_path, map_location=device), model.state_dict()
        same = {k: v for k, v in saved.items() if k in fresh and fresh[k].shape == v.shape}
        if len(same) < len(fresh):
            report("Сеть изменилась, продолжаю с подошедших весов", 0)
        model.load_state_dict(same, strict=False)
    elif not mine and not args.fresh and (args.out / f"{name}.onnx").exists():
        # Контрольной точки нет, но есть готовая модель: продолжаем с её весов, чтобы не учить всё с нуля.
        absent = load_weights(args.out / f"{name}.onnx", model)
        if absent is not None:
            show = lambda raw: losses(model, *data.batch(raw, device))
            calibrate(model, show, (data.read(rng.choice(train, args.batch, p=p)) for _ in range(12)))
            resumed = True
            report("Продолжаю с весов готовой модели" + (f", с нуля: {', '.join(sorted({'.'.join(k.split('.')[:2]) for k in absent}))}" if absent else ""), 0)
    args.epochs = args.epochs or (4 if resumed else 8)
    # Записей человека мало, поэтому проходим по ним больше раз.
    steps = min(max(len(train) // args.batch, 80 if mine else 20), MAX_STEPS)
    optimizer = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], 1e-3, weight_decay=1e-2)
    schedule = torch.optim.lr_scheduler.OneCycleLR(
        optimizer, 6e-4 if resumed else 1.5e-3, total_steps=steps * args.epochs, pct_start=0.15
    )
    report(f"{len(train)} примеров, {device}", 0)

    def upcoming():
        """Готовит следующие примеры заранее в другом потоке."""
        with ThreadPoolExecutor(1) as reader:
            ready = [reader.submit(data.read, rng.choice(train, args.batch, p=p)) for _ in range(3)]
            while True:
                yield ready.pop(0).result()
                ready.append(reader.submit(data.read, rng.choice(train, args.batch, p=p)))

    cuda = device == "cuda"
    if cuda:
        # Без подбора алгоритма свёртки на Windows считаются в семь раз медленнее, половинная точность даёт ещё вдвое.
        torch.backends.cudnn.benchmark = True
        model.to(memory_format=torch.channels_last)
    source = upcoming()
    # Проверке хватает нескольких тысяч примеров.
    check = rng.permutation(check)[:4000]
    started = time.time()
    for epoch in range(args.epochs):
        train_mode(model)
        for step in range(steps):
            views, nav, answers = data.batch(next(source), device)
            # Рулю скорость иногда прячем, а чтобы узнать скорость других машин, она нужна всегда.
            answers["pace"] = nav
            views, nav = augment(views, nav)
            with torch.autocast(device, dtype=torch.bfloat16, enabled=cuda):
                loss, *_ = losses(model, views, nav, answers)
            optimizer.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 5)
            optimizer.step()
            schedule.step()
            if step % 20 == 0:
                done = (epoch + step / steps) / args.epochs
                left = (time.time() - started) * (1 / done - 1) / 60 if done > 0.01 else None
                report("Учится" + (f", осталось примерно {max(round(left), 1)} мин" if left else ""), done)
        model.eval()
        errors, overlaps, choices, finds, spots = [], [], [], [], []
        with torch.no_grad():
            for chunk in np.array_split(check, max(len(check) // 128, 1)):
                _, error, overlap, right, found, spotted = losses(model, *data.batch(data.read(chunk), device))
                errors.append(error.cpu().numpy())
                choices.append(right.cpu().numpy())
                if overlap is not None:
                    overlaps.append(overlap.cpu().numpy())
                    finds.append(found.cpu().numpy())
                if spotted is not None:
                    spots.append(spotted.cpu().numpy())
        steer, speed = np.concatenate(errors).mean(0)
        summary = f"ошибка руля {steer * 100:.1f}%, скорости {speed * SPEED_SCALE:.1f} м/с"
        good, asked = np.sum(choices, 0)
        if asked:
            summary += f", полоса {100 * good / asked:.0f}%"
        if overlaps:
            both, either = np.sum(overlaps, 0)
            score = 100 * both / np.maximum(either, 1)
            names = ("дорога", "разметка", "машины", "люди", "места", "красный", "жёлтый", "зелёный")
            summary += ", зрение: " + ", ".join(f"{n} {s:.0f}%" for n, s in zip(names, score))
        for n, (true, named, caught, real, miss, count) in zip(("машин", "людей"), np.sum(finds, 0) if finds else ()):
            summary += f"; {n} найдено {100 * caught / max(real, 1):.0f}%, лишних {100 * (1 - true / max(named, 1)):.0f}%, промах {miss / max(count, 1):.2f} м"
        if spots:
            true, named, *rest = np.sum(spots, 0)
            shares = [f"{n} {100 * a / max(b, 1):.0f}%" for n, a, b in zip(("сзади", "до 30 м", "до 60", "до 90", "до 120", "дорога", "разметка"), rest[::2], rest[1::2])]
            summary += f"; вдали машин лишних {100 * (1 - true / max(named, 1)):.0f}%, найдено: " + ", ".join(shares)
        report(f"Эпоха {epoch + 1} из {args.epochs}: {summary}", (epoch + 1) / args.epochs)

    if args.out == parser.get_default("out"):
        torch.save(model.state_dict(), weights_path)
    source.close()
    export(model, data.specs, data.nav.shape[1], args.out / f"{name}.onnx", can_show)
    report(f"Готово за {(time.time() - started) / 60:.1f} мин: {summary}", 1)


if __name__ == "__main__":
    main()
