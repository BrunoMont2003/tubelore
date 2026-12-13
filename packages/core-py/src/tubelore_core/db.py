from collections.abc import Iterator
from contextlib import contextmanager

import psycopg
from pgvector.psycopg import register_vector
from psycopg_pool import ConnectionPool


@contextmanager
def connect(url: str, *, autocommit: bool = True) -> Iterator[psycopg.Connection]:
    """Open a connection with pgvector types registered; closed on exit."""
    with psycopg.connect(url, autocommit=autocommit) as conn:
        register_vector(conn)
        yield conn


def make_pool(url: str, *, min_size: int = 1, max_size: int = 10) -> ConnectionPool:
    """Pool of autocommit connections with pgvector types registered."""
    return ConnectionPool(
        url,
        min_size=min_size,
        max_size=max_size,
        kwargs={"autocommit": True},
        configure=register_vector,
        open=True,
    )
