"""Execute a reproducible patch test inside a real Jupyter kernel."""
from pathlib import Path
import nbformat as nb
from nbclient import NotebookClient

book = nb.v4.new_notebook(cells=[
    nb.v4.new_markdown_cell(r"""# Uniform axial bar
Units: N, mm, MPa. A square bar, zero Poisson ratio, fixed at x=0.
Uniform tensile traction at x=L is represented by four equal corner loads.
The linear solution is $u_x(L)=FL/(EA)$."""),
    nb.v4.new_code_cell('''import gmsh, subprocess, json, math
from pathlib import Path
F, L, E, width = 10000., 1000., 200000., 10.
A = width**2
gmsh.initialize()
try:
    gmsh.model.add("bar")
    gmsh.model.occ.addBox(0, 0, 0, L, width, width)
    gmsh.model.occ.synchronize()
    mesh = gmsh.model.mesh
    for _, edge in gmsh.model.getEntities(1):
        mesh.setTransfiniteCurve(edge, 11 if gmsh.model.occ.getMass(1, edge) > width else 2)
    for _, face in gmsh.model.getEntities(2):
        mesh.setTransfiniteSurface(face)
        mesh.setRecombine(2, face)
    mesh.setTransfiniteVolume(1)
    mesh.generate(3)
    gmsh.write("bar.msh")
    ids, xyz, _ = mesh.getNodes()
    tags, conn = mesh.getElementsByType(5)
    assert len(tags) == 10
    nodes = dict(zip(ids.tolist(), xyz.reshape(-1,3)))
finally:
    gmsh.finalize()'''),
    nb.v4.new_code_cell('''left = [i for i,p in nodes.items() if abs(p[0]) < 1e-7]
right = [i for i,p in nodes.items() if abs(p[0]-L) < 1e-7]
assert len(left) == len(right) == 4
lines = ["*NODE"] + [f"{i},{x:.10g},{y:.10g},{z:.10g}" for i,(x,y,z) in nodes.items()]
lines += ["*ELEMENT, TYPE=C3D8, ELSET=BAR"]
lines += [str(i)+","+ ",".join(map(str,c)) for i,c in enumerate(conn.reshape(-1,8),1)]
lines += ["*NSET,NSET=TIP", ",".join(map(str,right)), "*MATERIAL, NAME=STEEL", "*ELASTIC",
          f"{E},0.", "*SOLID SECTION, ELSET=BAR, MATERIAL=STEEL", "*BOUNDARY"]
lines += [f"{i},1,3" for i in left]
lines += ["*STEP", "*STATIC", "*CLOAD"] + [f"{i},1,{F/4}" for i in right]
lines += ["*NODE PRINT,NSET=TIP", "U", "*END STEP"]
Path("bar.inp").write_text(chr(10).join(lines)+chr(10))
with open("solver.log","w") as log:
    subprocess.run(["ccx", "bar"], stdout=log, stderr=subprocess.STDOUT, check=True)
print(Path("solver.log").read_text()[-400:])'''),
    nb.v4.new_code_cell('''rows = [line.split() for line in Path("bar.dat").read_text().splitlines()]
tip = {int(r[0]):float(r[1]) for r in rows if len(r)==4 and r[0].isdigit()}
assert set(tip)==set(right)
exact = F*L/(E*A)
result = dict(nodes=len(nodes), elements=len(tags), analytical_mm=exact,
              tip_mm=tip, numerical_mm=sum(tip.values())/len(tip),
              relative_error=max(abs(x-exact)/abs(exact) for x in tip.values()))
print(result)
assert all(math.isclose(x,exact,rel_tol=1e-6) for x in tip.values())
Path("result.json").write_text(json.dumps(result,indent=2))''')
])
try:
    NotebookClient(book, kernel_name="python3", timeout=600, startup_timeout=300).execute()
finally:
    nb.write(book, "bar.ipynb")
print(Path("result.json").read_text())
