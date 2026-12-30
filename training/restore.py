"""Достаёт веса из готовой модели .onnx, если контрольной точки рядом нет.

В .onnx нормировка (BatchNorm) уже вплавлена в свёртки. Чтобы сеть можно было учить дальше, она отделяется обратно:
статистика каждого слоя измеряется на записях, а масштаб и сдвиг подбираются так, что ответы остаются прежними.
"""

import onnx
import torch
from onnx import numpy_helper
from torch import nn


def load_weights(path, model):
    """Кладёт веса из .onnx в model. Возвращает имена частей, которых в файле нет, или None, если сеть другая."""
    graph = onnx.load(path).graph
    stored = {i.name: torch.from_numpy(numpy_helper.to_array(i).copy()) for i in graph.initializer}
    state = model.state_dict()
    found = {k: v for k, v in stored.items() if k in state and state[k].shape == v.shape}

    # Слитые свёртки названы по порядку, поэтому сопоставляются по пути модуля в имени узла.
    modules = dict(model.named_modules())
    fused = {}
    for node in graph.node:
        if node.op_type != "Conv" or not node.input[1].startswith("onnx::") or node.input[1] not in stored:
            continue
        parts = node.name.strip("/").split("/")[:-1]
        path_in_model = _module_path(parts, modules, stored[node.input[1]].shape)
        if path_in_model:
            fused[path_in_model] = (stored[node.input[1]], stored[node.input[2]])
    with torch.no_grad():
        for name, (weight, bias) in fused.items():
            parent, index = name.rsplit(".", 1)
            norm = f"{parent}.{int(index) + 1}"
            found[f"{name}.weight"] = weight
            found[f"{norm}.bias"] = bias
            found[f"{norm}.weight"] = torch.full_like(bias, (1 + modules[norm].eps) ** 0.5)
            found[f"{norm}.running_mean"], found[f"{norm}.running_var"] = torch.zeros_like(bias), torch.ones_like(bias)
    # Части, добавленные в сеть позже, в файле не найдутся. Но если не нашлось почти ничего, это другая сеть.
    norms = sum(isinstance(m, nn.BatchNorm2d) for m in modules.values())
    if len(fused) < norms * 0.5:
        return None
    model.restored = [modules[f"{n.rsplit('.', 1)[0]}.{int(n.rsplit('.', 1)[1]) + 1}"] for n in fused]
    model.load_state_dict(found, strict=False)
    return sorted(k for k in state if k not in found and not k.endswith(("num_batches_tracked", "grids")))


def _module_path(parts, modules, shape):
    """В имени узла есть только хвост пути: слои вида сверху вызываются не через forward, и начало теряется."""
    last = parts[-1]
    ends = [n for n, m in modules.items() if isinstance(m, nn.Conv2d) and m.weight.shape == shape and m.bias is None]
    tail = ".".join(p for i, p in enumerate(parts) if i == len(parts) - 1 or not parts[i + 1].startswith(p + "."))
    for name in ends:
        if name == last or name.endswith("." + tail) or name == tail:
            return name
    return None


@torch.no_grad()
def calibrate(model, forward, batches):
    """Измеряет настоящую статистику слоёв нормировки, не меняя ответов сети. forward(batch) прогоняет сеть."""
    norms = model.restored
    sums = {m: [0, 0.0, 0.0] for m in norms}

    def watch(m, inputs):
        x = inputs[0].double()
        s = sums[m]
        s[0] += x.numel() // x.shape[1]
        s[1] = s[1] + x.sum((0, 2, 3))
        s[2] = s[2] + (x * x).sum((0, 2, 3))

    hooks = [m.register_forward_pre_hook(watch) for m in norms]
    model.eval()
    for batch in batches:
        forward(batch)
    for h in hooks:
        h.remove()
    for m, (n, total, squares) in sums.items():
        mean = total / n
        var = (squares / n - mean**2).clamp(min=1e-4)
        m.running_mean.copy_(mean)
        m.running_var.copy_(var)
        m.weight.copy_((var + m.eps).sqrt())
        m.bias.add_(mean.float())
