"""Independent N, mm, kg check of the fixed Python solver, without a server."""

import json
import subprocess
import sys
import unittest
from fractions import Fraction as Q
from pathlib import Path


SOLVER = Path(__file__).resolve().parents[2] / "server/engineering/beam.py"


def run(data):
    return subprocess.run(
        [sys.executable, "-I", "-S", str(SOLVER)], input=data, text=True,
        capture_output=True, timeout=5, check=False,
    )


def model(length=500, width=40, height=50, mass=5, material="6061-T6"):
    return dict(material=material, length_mm=length, width_mm=width, height_mm=height,
                payload={"unit": "kg", "value": mass})


class BeamCheck(unittest.TestCase):
    def near(self, actual, reference):
        # No relative tolerance can hide nonzero movement at the fixed end.
        self.assertLessEqual(abs(Q(actual) - reference), abs(reference) / 10**8)

    def test_equilibrium_and_displacement(self):
        for case in (
            model(), model(width=44), model(width=46), model(width=100),
            model(750, 32, 25, 8.5), model(1225.5, 70.25, 55.75, 19.75),
            model(1000, 30, 20, 10), model(360, 18, 12, 0.125),
            model(271.7, 20, 27.17), model(12000.5, 360, 670, 230),
            model(material="S235"),
        ):
            with self.subTest(case=case):
                proc = run(json.dumps(case))
                self.assertEqual(proc.returncode, 0, proc.stderr)
                result = json.loads(proc.stdout)
                self.assertEqual(result["method"], "Euler-Bernoulli FEM v1")
                self.assertEqual(result["elements"], 16)
                length, width, height = (Q(str(case[k])) for k in ("length_mm", "width_mm", "height_mm"))
                modulus, density = (210000, 7850) if case["material"] == "S235" else (68900, 2700)
                force = Q(str(case["payload"]["value"])) * Q("9.80665")
                rigidity = modulus * width * height**3 / 12
                tip = force * length**3 / (3 * rigidity)
                self.assertEqual(result["mass_kg"], float(density * length * width * height / 10**9))
                self.near(result["root_mpa"], force * length / (width * height**2 / 6))
                self.near(result["tip_mm"], tip)
                points = result["samples_mm"]
                self.assertEqual(len(points), 17)
                self.assertEqual(points[-1][1], result["tip_mm"])
                for i, (x, displacement) in enumerate(points):
                    t = Q(i, 16)
                    self.near(x, t * length)
                    self.near(displacement, tip * t**2 * (3 - t) / 2)

                # The cubic deflection curve permits exact one-sided differences.
                # Infer reactions from the samples, independently of the solver.
                d = length / 4
                y0, y1, y2, y3, y4 = (Q(y) for _, y in points[::4])
                self.near(-rigidity * (y3 - 3*y2 + 3*y1 - y0) / d**3, force)
                self.near(rigidity * (2*y0 - 5*y1 + 4*y2 - y3) / d**2, force * length)
                self.assertLess(abs(2*y4 - 5*y3 + 4*y2 - y1) * rigidity / d**2, force * length / 10**8)
                self.assertLess(abs(-11*y0 + 18*y1 - 9*y2 + 2*y3) / (6*d), tip / length / 10**8)

    def test_invalid_input_produces_no_result(self):
        good = json.dumps(model())
        for raw in [
            *(json.dumps(case) for case in (
                model(length=100), model(271.69999999999993, 20, 27.17),
                model(width=20001), model(height=0), model(width=True),
                model(mass=0.0009), model(mass=10001), model(material="6061"),
                {**model(), "payload": {"value": 5, "unit": "N"}},
                {**model(), "payload": {"value": 5, "unit": "kg", "max": 3}},
                {**model(), "capacity": 5},
            )),
            good.replace("500", "499.99999999999999999999"),
            '{"width_mm":10,' + good[1:], good + " " * 4096,
        ]:
            with self.subTest(case=raw[:150]):
                proc = run(raw)
                self.assertNotEqual(proc.returncode, 0)
                self.assertEqual(proc.stdout, "")
                self.assertIn("Invalid beam model", proc.stderr)


if __name__ == "__main__":
    unittest.main()
