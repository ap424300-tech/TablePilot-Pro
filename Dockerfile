FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    ENVIRONMENT=production \
    PORT=5000 \
    HOST=0.0.0.0 \
    TRUST_PROXY=true \
    SECURE_COOKIES=true \
    OTP_DEV_CONSOLE=false

WORKDIR /app

# Install dependencies first for better layer caching
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source (secrets & DB excluded by .dockerignore)
COPY app.py auth.py config.py db.py otp_util.py qr_util.py wsgi.py ./
COPY frontend ./frontend

# Create non-root runtime user and writable data directory
RUN useradd --create-home --shell /usr/sbin/nologin appuser \
    && mkdir -p /app/data /app/frontend/uploads \
    && chown -R appuser:appuser /app

USER appuser

EXPOSE 5000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import os, urllib.request; port=os.environ.get('PORT','5000'); urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health', timeout=3)" || exit 1

# Single worker with threads keeps SQLite WAL writes & in-memory rate limiting consistent
CMD ["sh", "-c", "gunicorn --workers 1 --threads 4 --timeout 60 --bind 0.0.0.0:${PORT:-5000} wsgi:app"]
