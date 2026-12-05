from .base import ProviderAdapter
from .elpro import elpro_adapter
from .tive import tive_adapter

ADAPTERS: tuple[ProviderAdapter, ...] = (tive_adapter, elpro_adapter)


def adapter_for_slug(slug: str) -> ProviderAdapter | None:
    return next((a for a in ADAPTERS if a.slug == slug.lower()), None)


def adapter_for_provider(provider: str) -> ProviderAdapter | None:
    return next((a for a in ADAPTERS if a.provider == provider), None)
