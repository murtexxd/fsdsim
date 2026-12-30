"""Сеть водителя: четыре камеры и навигатор на входе, руль и желаемая скорость на выходе.

Рядом с ними сеть рисует, что она видит: дорогу, разметку, машины и людей сверху (BirdsEye).
"""

import math

import torch
from torch import nn
from torch.nn import functional as F

SPEED_SCALE = 10.0
# Быстрее машина не умеет: на пустом автобане сеть просит столько, и это полный газ.
TOP_SPEED = 62.0

# Вид сверху: те же числа в src/sensors/viewGrid.ts.
GRID_ROWS, GRID_COLS, CELL = 136, 64, 0.5
AHEAD, SIDE = 56.0, 16.0
# Дорога, разметка, машины, люди, свободные места, красный, жёлтый и зелёный светофоры.
LAYERS = 8

# Ответ про машины и людей, по клеткам вдвое крупнее: насколько вероятно, что здесь центр машины и центр человека,
# сдвиг центра машины от середины клетки, её направление (cos, sin) и скорость, сдвиг и скорость человека.
# Порядок тот же в src/neural/objects.ts. Скорости делятся на свои шкалы.
OBJECTS = 12
CAR_SPEED, PERSON_SPEED = 10.0, 2.0

DEPTH_BINS, DEPTH_MAX = 28, 60.0
CHANNELS = 24
WIDE = 56


def conv(a, b, kernel=3):
    return nn.Sequential(nn.Conv2d(a, b, kernel, 2, kernel // 2, bias=False), nn.BatchNorm2d(b), nn.ReLU())


def keep(a, b):
    return nn.Sequential(nn.Conv2d(a, b, 3, 1, 1, bias=False), nn.BatchNorm2d(b), nn.ReLU())


class Lift(nn.Module):
    """Столбец картинки смотрит в одну сторону: раскладывает его признаки по дальности."""

    def __init__(self, channels, height):
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv1d(channels * height, 128, 3, padding=1), nn.ReLU(), nn.Conv1d(128, CHANNELS * DEPTH_BINS, 1)
        )

    def forward(self, x):
        n, c, h, w = x.shape
        return self.net(x.reshape(n, c * h, w)).view(n, CHANNELS, DEPTH_BINS, w)


def camera_grid(camera):
    """Для каждой клетки вида сверху: из какого столбца камеры и с какой дальности брать признаки."""
    rows, cols = GRID_ROWS // 2, GRID_COLS // 2
    forward = AHEAD - (torch.arange(rows) + 0.5) * CELL * 2
    right = (torch.arange(cols) + 0.5) * CELL * 2 - SIDE
    forward, right = torch.meshgrid(forward - camera["forward"], right - camera["right"], indexing="ij")
    yaw = math.radians(camera["yaw"])
    depth = forward * math.cos(yaw) + right * math.sin(yaw)
    aside = right * math.cos(yaw) - forward * math.sin(yaw)
    half = math.tan(math.radians(camera["across"]) / 2)
    ok = depth > 0.3
    u = torch.where(ok, aside / (depth.clamp(min=0.3) * half), torch.tensor(5.0))
    v = (depth.clamp(min=0) / DEPTH_MAX).sqrt() * 2 - 1
    return torch.stack([u, v], -1).unsqueeze(0)


class Refine(nn.Module):
    """Уточняет вид сверху, глядя на соседние клетки; dilation раздвигает взгляд до длины машины."""

    def __init__(self, dilation):
        super().__init__()
        self.net = nn.Sequential(
            nn.Conv2d(WIDE, WIDE, 3, 1, dilation, dilation, bias=False), nn.BatchNorm2d(WIDE), nn.ReLU(),
            nn.Conv2d(WIDE, WIDE, 1, bias=False), nn.BatchNorm2d(WIDE),
        )  # fmt: skip

    def forward(self, x):
        return F.relu(x + self.net(x))


class BirdsEye(nn.Module):
    """Переносит признаки камер на вид сверху по их известному положению на машине."""

    def __init__(self, cameras):
        super().__init__()
        self.front, self.side = Lift(48, 14), Lift(32, 6)
        # Подробные признаки: линии и промежутки между машинами на грубых теряются.
        self.front_sharp, self.side_sharp = Lift(36, 28), Lift(24, 12)
        self.far = Lift(48, 12)
        # Сетки хранятся в весах, чтобы модель «как я» получила их вместе со зрением.
        empty = torch.zeros(5, GRID_ROWS // 2, GRID_COLS // 2, 2)
        self.register_buffer("grids", torch.cat([camera_grid(c) for c in cameras]) if cameras else empty)
        self.coarse = nn.Sequential(keep(CHANNELS, WIDE), *(Refine(d) for d in (1, 2, 1)))
        # Мелкие клетки получаются из каналов крупных: свёртки по мелкой сетке в пять раз медленнее.
        self.fine = nn.Sequential(keep(WIDE, 48), nn.Conv2d(48, LAYERS * 4, 1), nn.PixelShuffle(2))
        self.objects = nn.Sequential(keep(WIDE, 48), nn.Conv2d(48, OBJECTS, 1))
        # Наша скорость с GPS: без неё по кадрам видно только, насколько быстрее или медленнее нас едет другая машина.
        self.pace = nn.Linear(1, WIDE)
        nn.init.zeros_(self.pace.weight)
        nn.init.zeros_(self.pace.bias)
        # Почти везде пусто: с таким началом сеть не тратит первые эпохи на то, чтобы это понять.
        with torch.no_grad():
            self.objects[1].bias[:2] = -4

    def things(self, seen, nav):
        """Машины и люди поштучно. Первое число навигатора это скорость с GPS."""
        return self.objects(seen + self.pace(nav[:, :1])[:, :, None, None])

    def features(self, front, sides, far, front_sharp, sides_sharp):
        """Признаки на крупной сетке вида сверху; fine превращает их в слои, objects в машины и людей."""
        polar = [self.front(front), *(self.side(s) for s in sides)]
        sharp = [self.front_sharp(front_sharp), *(self.side_sharp(s) for s in sides_sharp)]
        views = [*enumerate(polar), *enumerate(sharp), (4, self.far(far))]
        flat = sum(F.grid_sample(p, self.grids[i : i + 1].expand(p.shape[0], -1, -1, -1), align_corners=False) for i, p in views)
        return self.coarse(flat)


class Driver(nn.Module):
    # Части, которые отвечают за зрение, а не за решения.
    VISION = ("front_low.", "side_low.", "far_low.", "birds_eye.")

    def __init__(self, nav_size, cameras=None):
        super().__init__()
        self.front_low = nn.Sequential(conv(6, 24, 5), conv(24, 36), conv(36, 48))
        self.front_high = nn.Sequential(
            conv(48, 64), nn.Flatten(), nn.Dropout(0.2), nn.Linear(64 * 7 * 16, 256), nn.ReLU()
        )
        # Боковые и задняя камеры делят веса: видят они похожее.
        self.side_low = nn.Sequential(conv(3, 16, 5), conv(16, 24), conv(24, 32))
        self.side_high = nn.Sequential(nn.Flatten(), nn.Linear(32 * 6 * 12, 48), nn.ReLU())
        # Увеличенная середина переднего кадра: дальние машины, люди и светофоры.
        self.far_low = nn.Sequential(conv(3, 24, 5), conv(24, 36), keep(36, 48))
        self.far_high = nn.Sequential(conv(48, 32), nn.Flatten(), nn.Linear(32 * 6 * 16, 64), nn.ReLU())
        self.birds_eye = BirdsEye(cameras)
        self.nav = nn.Sequential(nn.Linear(nav_size, 48), nn.ReLU())
        self.trunk = nn.Sequential(nn.Linear(256 + 64 + 48 * 3 + 48, 192), nn.ReLU(), nn.Dropout(0.1))
        # Отдельный выход на каждую команду навигатора: прямо, направо, налево.
        self.heads = nn.Linear(192, 3 * 2)
        # Причины торможения. Нужны только при обучении: заставляют замечать светофоры и людей.
        self.reasons = nn.Linear(192, 3)
        # Сигнал нашего светофора: нет, красный, жёлтый, зелёный. Смотрит только на переднюю камеру.
        self.light = nn.Linear(256 + 64, 4)
        # Стиль: агрессивность, нарушения и полоса, по которой едем. Меняет руль и скорость и выбирает полосу шоссе.
        # Места машин вокруг берёт с вида сверху: по нему видно, какая полоса свободна.
        self.around = nn.Sequential(nn.AvgPool2d(4), nn.Conv2d(WIDE, 16, 1), nn.ReLU(), nn.Flatten())
        self.manner = nn.Sequential(
            nn.Linear(192 + 48 + 256 + 64 + 3 + 16 * 17 * 8, 128), nn.ReLU(), nn.Dropout(0.1), nn.Linear(128, 64), nn.ReLU()
        )
        self.change = nn.Linear(64 + 3, 3 * 2)
        self.lane = nn.Linear(64 + 3, 1)
        # Новая часть сначала ни на что не влияет: доучивание начинается ровно с прежнего поведения.
        for p in (*self.change.parameters(), *self.lane.parameters()):
            nn.init.zeros_(p)

    def see(self, front, rear, left, right, far, front_before):
        def image(x):
            return x.permute(0, 3, 1, 2).float() / 127.5 - 1

        # Два кадра подряд показывают движение: идёт человек или стоит, приближается ли машина.
        front_sharp = self.front_low[:2](torch.cat([image(front), image(front_before)], 1))
        sides_sharp = [self.side_low[:2](image(x)) for x in (rear, left, right)]
        sides = [self.side_low[2](s) for s in sides_sharp]
        return self.front_low[2](front_sharp), sides, self.far_low(image(far)), front_sharp, sides_sharp

    def think(self, ahead, sides, far, nav, seen, style):
        front = torch.cat([self.front_high(ahead), self.far_high(far)], 1)
        where = self.nav(nav)
        z = self.trunk(torch.cat([front, *(self.side_high(s) for s in sides), where], 1))
        # Зрение учится только на своей задаче, поэтому через вид сверху решения его не меняют.
        m = torch.cat([self.manner(torch.cat([z, where, front, style, self.around(seen.detach())], 1)), style], 1)
        out = (self.heads(z) + self.change(m)).view(-1, 3, 2)
        return (out * nav[:, 1:4].unsqueeze(2)).sum(1), self.reasons(z), self.light(front), self.lane(m)[:, 0]

    def forward(self, front, rear, left, right, far, front_before, nav, style):
        """Руль в [-1, 1] и скорость в м/с; вид сверху и сигнал светофора как вероятности; куда перестроиться: 1 влево, 0 вправо, 0.5 никуда."""
        ahead, sides, far, *sharp = self.see(front, rear, left, right, far, front_before)
        seen = self.birds_eye.features(ahead, sides, far, *sharp)
        out, _, light, lane = self.think(ahead, sides, far, nav, seen, style)
        control = torch.stack([out[:, 0].clamp(-1, 1), (out[:, 1] * SPEED_SCALE).clamp(0, TOP_SPEED)], 1)
        objects = self.birds_eye.things(seen, nav)
        objects = torch.cat([objects[:, :2].sigmoid(), objects[:, 2:]], 1)
        return control, self.birds_eye.fine(seen).sigmoid(), light.softmax(1), lane.sigmoid(), objects
