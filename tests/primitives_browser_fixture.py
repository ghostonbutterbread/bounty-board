"""Disposable synthetic backend for the Primitives browser test (static/tests/primitives.synthetic.test.cjs).
Everything is fictional; the root is given by the test (tests/primitives_fixture.py builds it). Read-only server."""
import sys
from pathlib import Path

import app
from tests.primitives_fixture import make_root

root = Path(sys.argv[1])
make_root(root)
server = app.make_server(root, port=0)
print(server.server_port, flush=True)
server.serve_forever()
