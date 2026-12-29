"""Чтение датасетов .nrec (формат описан в src/env/dataset.ts)."""

import json
from pathlib import Path

import numpy as np


def load(path):
    """Возвращает (columns, frames, header).

    columns: {имя: массив [строки, размер]};
    frames: [строки, байты] uint8, отображён с диска; разрезается по header["frames"].
    """
    with Path(path).open("rb") as f:
        head = int.from_bytes(f.read(4), "little")
        header = json.loads(f.read(head))
    rows = header["rows"]
    width = sum(c["size"] for c in header["columns"])
    data = np.fromfile(path, "<f4", rows * width, offset=4 + head).reshape(rows, width)

    columns, k = {}, 0
    for c in header["columns"]:
        columns[c["name"]] = data[:, k : k + c["size"]]
        k += c["size"]

    size = sum(f["width"] * f["height"] * f.get("channels", 3) for f in header["frames"])
    frames = np.memmap(path, np.uint8, "r", 4 + head + rows * width * 4, (rows, size)) if size else None
    return columns, frames, header


if __name__ == "__main__":
    import sys

    columns, frames, header = load(sys.argv[1])
    print(header["meta"])
    for name, values in columns.items():
        print(f"{name:10} {values.shape}  min {values.min():.3f}  max {values.max():.3f}")
    print("frames    ", None if frames is None else frames.shape)
