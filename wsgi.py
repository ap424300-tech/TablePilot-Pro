"""Production WSGI entry point for TablePilot Pro.

Linux (Gunicorn):   gunicorn --workers 1 --threads 4 --timeout 60 --bind 0.0.0.0:5000 wsgi:app
Windows (Waitress): waitress-serve --host=0.0.0.0 --port=5000 --threads=8 wsgi:app
Direct run:         python wsgi.py
"""

from app import app
from config import HOST, PORT

if __name__ == "__main__":
    from waitress import serve

    print(f"Serving TablePilot Pro with Waitress on http://{HOST}:{PORT}", flush=True)
    serve(app, host=HOST, port=PORT, threads=8)
