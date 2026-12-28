"""Reuse bar.inp from the axial bar Notebook. Compare five new CalculiX runs."""
from pathlib import Path
import math
import subprocess

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.ticker import StrMethodFormatter
import pandas as pd

deck = Path("bar.inp").read_text().splitlines()
start = deck.index("*CLOAD") + 1
stop = deck.index("*NODE PRINT,NSET=TIP")
loads = [row.split(",") for row in deck[start:stop]]
if len(loads) != 4 or any(dir_ != "1" or float(force) != 2500 for _, dir_, force in loads):
    raise ValueError("Use bar.inp directly from the 10 kN demonstration")
rows = []
for force in (0, 2500, 5000, 7500, 10000):
    case = f"load-{force}"
    values = [f"{node},1,{force / 4}" for node, _, _ in loads]
    Path(case + ".inp").write_text("\n".join(deck[:start] + values + deck[stop:]) + "\n")
    with open(case + ".log", "w") as log:
        subprocess.run(["ccx", case], stdout=log, stderr=subprocess.STDOUT, check=True)
    lines = [line.split() for line in Path(case + ".dat").read_text().splitlines()]
    tips = {row[0]: float(row[1]) for row in lines if len(row) == 4 and row[0].isdigit()}
    exact = force * 1000 / (200000 * 100)
    if set(tips) != {row[0] for row in loads} or not all(
        math.isclose(u, exact, rel_tol=1e-6, abs_tol=1e-12) for u in tips.values()
    ):
        raise ValueError(f"Unexpected tip displacement for {case}: {tips}")
    rows.append((force, sum(tips.values()) / 4, exact, max(abs(u - exact) for u in tips.values())))

table = pd.DataFrame(rows, columns=["force_N", "displacement_mm", "analytical_mm", "max_abs_error_mm"])
table.to_csv("points.csv", index=False)
print("pandas", pd.__version__, "matplotlib", matplotlib.__version__)
print(table.to_string(index=False))

fig, ax = plt.subplots(figsize=(8.4, 5.2), dpi=160)
fig.subplots_adjust(left=.127, right=.93, bottom=.18, top=.78)
fig.text(.127, .893, "Axial displacement under tension", size=19, color="#172c3e", weight="bold")
fig.text(.127, .830, "L = 1,000 mm     A = 100 mm²     E = 200 GPa     ν = 0", size=11, color="#425c70")
ax.plot(table.force_N, table.analytical_mm, color="#08746c", linewidth=2.5, label="FL / (EA)", zorder=2)
ax.scatter(table.force_N, table.displacement_mm, facecolors="white", edgecolors="#1d4874",
           s=74, linewidth=2.4, zorder=3, label="CalculiX, mean of 4 tip nodes")
ax.set_xlabel("Force (N)", labelpad=10)
ax.set_ylabel("Displacement (mm)", labelpad=8)
ax.set_xticks(table.force_N)
ax.set_yticks(table.analytical_mm)
ax.xaxis.set_major_formatter(StrMethodFormatter("{x:,.0f}"))
ax.yaxis.set_major_formatter(StrMethodFormatter("{x:.3f}"))
ax.set_xlim(-400, 10400)
ax.set_ylim(-.025, .535)
ax.set_axisbelow(True)
ax.grid(axis="y", linewidth=.9, color="#dbe3ea")
ax.spines[["top", "right"]].set_visible(False)
ax.spines[["left", "bottom"]].set_color("#a6b8c6")
ax.tick_params(axis="both", colors="#314e65", length=3, pad=6)
ax.legend(loc="upper left", frameon=False, labelspacing=.85)
fig.savefig("comparison.png")
