"""
Centralized logging configuration for the RAG service.

To change logging behavior across all pipeline modules, edit the constants
below or set the LOG_LEVEL environment variable at runtime.

  LOG_LEVEL env var: DEBUG | INFO | WARNING | ERROR  (default: INFO)
"""
import logging
import os

# ── Edit these to change logging behavior ──────────────────────────────────
LOG_LEVEL   = os.getenv("LOG_LEVEL", "INFO").upper()
LOG_FORMAT  = "%(asctime)s [%(levelname)-8s] %(name)-30s %(message)s"
DATE_FORMAT = "%Y-%m-%d %H:%M:%S"

# Third-party loggers to silence (set to WARNING unless debugging those libs)
_QUIET_LOGGERS = [
    "uvicorn.access",
    "sqlalchemy.engine",
    "httpx",
    "httpcore",
]
# ───────────────────────────────────────────────────────────────────────────


def get_logger(name: str) -> logging.Logger:
    """Return a named logger. Usage at module top: logger = get_logger(__name__)"""
    return logging.getLogger(name)


def setup_logging() -> None:
    """Configure root logging. Call once at app startup (main.py)."""
    logging.basicConfig(
        level=LOG_LEVEL,
        format=LOG_FORMAT,
        datefmt=DATE_FORMAT,
        force=True,
    )
    for name in _QUIET_LOGGERS:
        logging.getLogger(name).setLevel(logging.WARNING)
