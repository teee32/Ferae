"""Small static Euler-Bernoulli finite element example.

Fixed left end, downward point force at the free end, rectangular section.
No external packages, files, shell, or executable input. SI internally.
"""

import json
import math
import sys
from decimal import Decimal, InvalidOperation
from fractions import Fraction


def fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate model field")
    return obj


def measurement(token):
    value = float(token)
    if not math.isfinite(value) or Decimal(str(value)) != Decimal(token):
        raise ValueError("Measurement would lose precision")
    return value


def dimensions(model):
    # The standalone example has no service in front of it. Use the same
    # physical range and decimal aspect ratio as the project adapter.
    axes = ("length_mm", "width_mm", "height_mm")
    if not isinstance(model, dict) or model.keys() != {*axes, "payload", "material"}:
        raise ValueError("Expected material, length_mm, width_mm, height_mm and payload")
    if model["material"] not in ("6061-T6", "S235"):
        raise ValueError("Expected 6061-T6 or S235")
    payload = model["payload"]
    if (not isinstance(payload, dict) or payload.keys() != {"unit", "value"} or
            payload["unit"] != "kg" or type(payload["value"]) not in (float, int) or
            not 0.001 <= payload["value"] <= 10000):
        raise ValueError("Expected an applied mass of 0.001 to 10000 kg")
    if not all(type(model[k]) in (float, int) and 1 <= model[k] <= 20000 for k in axes):
        raise ValueError("Expected dimensions of 1 to 20000 mm")
    sizes = tuple(Fraction(str(model[k])) for k in axes)
    if sizes[0] < 10 * sizes[2]:
        raise ValueError("Length must be at least ten times the height")
    return sizes


def solve_system(matrix, forces):
    """Partial pivoting on the free DOFs of this bounded example."""
    n = len(forces)
    for col in range(n):
        pivot = max(range(col, n), key=lambda i: abs(matrix[i][col]))
        if matrix[pivot][col] == 0:
            raise ValueError("Singular stiffness")
        matrix[pivot], matrix[col] = matrix[col], matrix[pivot]
        forces[pivot], forces[col] = forces[col], forces[pivot]
        for i in range(col + 1, n):
            scale = matrix[i][col] / matrix[col][col]
            for j in range(col, n):
                matrix[i][j] -= scale * matrix[col][j]
            forces[i] -= scale * forces[col]
    solution = [0.0] * n
    for i in reversed(range(n)):
        tail = sum(matrix[i][j] * solution[j] for j in range(i + 1, n))
        solution[i] = (forces[i] - tail) / matrix[i][i]
    return solution


def analyze(model):
    # The payload is an applied test mass, not a rated capacity.
    volume_mm3 = math.prod(dimensions(model))
    length, width, height = [model[key] / 1000 for key in ("length_mm", "width_mm", "height_mm")]
    load = model["payload"]["value"] * 9.80665
    modulus, density = {"6061-T6": (68.9e9, 2700), "S235": (210e9, 7850)}[model["material"]]
    inertia = width * height**3 / 12
    count = 16
    dx = length / count
    scale = modulus * inertia / dx**3
    # Each node contributes transverse displacement and slope.
    element = [
        [12, 6*dx, -12, 6*dx],
        [6*dx, 4*dx**2, -6*dx, 2*dx**2],
        [-12, -6*dx, 12, -6*dx],
        [6*dx, 2*dx**2, -6*dx, 4*dx**2],
    ]
    size = 2 * (count + 1)
    stiffness = [[0.0] * size for _ in range(size)]
    for e in range(count):
        for i in range(4):
            for j in range(4):
                stiffness[2*e+i][2*e+j] += scale * element[i][j]
    force = [0.0] * size
    force[-2] = load
    # Remove both constrained DOFs at node 0.
    free = solve_system([row[2:] for row in stiffness[2:]], force[2:])
    displacement = [0.0, 0.0] + free
    moment = abs(sum(k*u for k, u in zip(stiffness[1], displacement)))
    return {
        "method": "Euler-Bernoulli FEM v1",
        "elements": count,
        "mass_kg": float(volume_mm3 * density / 10**9),
        "tip_mm": displacement[-2] * 1000,
        "root_mpa": moment * height / (2 * inertia) / 1e6,
        "samples_mm": [[i * dx * 1000, u * 1000] for i, u in enumerate(displacement[::2])],
    }


if __name__ == "__main__":
    try:
        # The Linux adapter supplies a binary file, the CLI has a text stdin.
        data = getattr(sys.stdin, "buffer", sys.stdin).read(4097)
        if len(data) > 4096:
            raise ValueError("Beam model exceeds 4096 bytes")
        request = json.loads(data.decode("utf-8-sig"), object_pairs_hook=fields, parse_float=measurement)
        print(json.dumps(analyze(request), allow_nan=False))
    except (InvalidOperation, RecursionError, ValueError) as error:
        sys.exit(f"Invalid beam model: {error}")
