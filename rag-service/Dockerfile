FROM python:3.12-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    libpq-dev gcc \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.lock .
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install -r requirements.lock

COPY . .

EXPOSE 8000

# Production default: no --reload. The dev workflow (dev.sh / docker-compose.yml)
# overrides this command to enable hot reload against a bind-mounted source tree.
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
