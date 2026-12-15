"""Disposable synthetic backend for the Hunt browser test (static/tests/hunt.synthetic.test.cjs).
Everything is fictional; the root is given by the test (tests/hunt_fixture.py builds it). Read-only server."""
import sys
from pathlib import Path

import app
from tests.hunt_fixture import make_root

root = Path(sys.argv[1])
make_root(root, home=Path.home())   # the test's isolated HOME
server = app.make_server(root, port=0)
print(server.server_port, flush=True)
server.serve_forever()
