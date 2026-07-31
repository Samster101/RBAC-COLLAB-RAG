class EmbeddingProviderError(Exception):
    """Raised when the configured embedding provider cannot serve a request."""

    def __init__(
        self,
        message: str,
        *,
        retryable: bool = True,
        status_code: int = 503,
    ):
        super().__init__(message)
        self.retryable = retryable
        self.status_code = status_code
