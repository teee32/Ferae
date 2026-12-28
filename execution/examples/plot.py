"""Plot the supplied synthetic load series. No network or display needed."""
from pathlib import Path
import matplotlib.pyplot as plt
import pandas as pd

table = pd.read_csv(Path("points.csv"))
axes = table.plot(x="force_N", y="displacement_mm", marker="o", legend=False,
                  title="Axial bar", xlabel="Force (N)", ylabel="Displacement (mm)")
axes.grid(alpha=0.2)
axes.get_figure().tight_layout()
plt.savefig("chart.png", dpi=150)
print(f"Saved chart.png from {len(table)} rows")
