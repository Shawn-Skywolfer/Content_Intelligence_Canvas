from __future__ import annotations

import threading
from functools import lru_cache

from app.config import Settings
from app.repositories.knowledge_manifest import KnowledgeManifestRepository
from app.repositories.lance_chunk_store import LanceChunkStore
from app.repositories.workspace import WorkspaceRepository
from app.services.ai.gateway import AIProviderGateway
from app.services.ai.provider_health import ProviderHealthTracker
from app.services.ai.provider_tests import ProviderTestJobs
from app.services.ai.secret_store import LocalSecretStore
from app.services.knowledge.chunker import HeadingAwareChunker
from app.services.knowledge.indexer import WikiIndexService
from app.services.knowledge.parser import WikiMarkdownParser
from app.services.knowledge.wiki_reasoning import WikiReasoningService
from app.services.knowledge.agent_context import AgentContextService
from app.services.knowledge.refresh_jobs import KnowledgeRefreshJobs
from app.services.retrieval.embedding import LocalHashEmbeddingProvider
from app.services.retrieval.hybrid import HybridRetrievalService
from app.services.workflow import ContentWorkflowService
from app.services.studio import StudioService
from app.services.network_settings import NetworkSettings
from app.services.mcp_search import McpSearchService
from app.services.deepseek_web import DeepSeekWebService, DeepSeekWebTestJobs, WebSearchService


class AppContainer:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        settings.data_dir.mkdir(parents=True, exist_ok=True)
        self.embeddings = LocalHashEmbeddingProvider(settings.retrieval.embedding_dimensions)
        self.manifest = KnowledgeManifestRepository(settings.data_dir / "app.db")
        self.manifest.interrupt_source_parses()
        self.workspace = WorkspaceRepository(settings.data_dir / "app.db")
        self.workspace.interrupt_magic_jobs()
        self.workspace.interrupt_studio_jobs()
        self.secrets = LocalSecretStore(settings.data_dir / "secrets.json")
        self.network = NetworkSettings(self.workspace, self.secrets)
        self.network.migrate_inheritance()
        self.chunk_store = LanceChunkStore(
            settings.data_dir / "lancedb", self.embeddings.dimensions
        )
        self.indexer = WikiIndexService(
            manifest=self.manifest,
            store=self.chunk_store,
            parser=WikiMarkdownParser(),
            chunker=HeadingAwareChunker(
                settings.retrieval.max_chunk_chars, settings.retrieval.min_chunk_chars
            ),
            embeddings=self.embeddings,
        )
        self.retrieval = HybridRetrievalService(
            self.manifest, self.chunk_store, self.embeddings, settings.retrieval
        )
        self.ai = AIProviderGateway(self.workspace, self.secrets)
        self.ai.auto_failover = settings.auto_failover
        self.ai.health = ProviderHealthTracker(settings.provider_failure_threshold, settings.provider_cooldown_seconds)
        self.provider_tests = ProviderTestJobs(self.ai)
        self.agent_context = AgentContextService(self.manifest, self.ai)
        self.refresh_jobs = KnowledgeRefreshJobs(self.manifest, self.indexer, self.agent_context)
        self.mcp_search = McpSearchService(self.workspace, self.secrets)
        self.deepseek_web = DeepSeekWebService(self.workspace, self.secrets)
        self.deepseek_web_tests = DeepSeekWebTestJobs(self.deepseek_web)
        self.web_search = WebSearchService(self.workspace, self.mcp_search, self.deepseek_web)
        self.wiki_reasoning = WikiReasoningService(self.retrieval, self.chunk_store, self.ai, self.agent_context)
        self.workflow = ContentWorkflowService(
            self.workspace, self.retrieval, self.chunk_store, self.ai, self.wiki_reasoning,
            self.web_search,
        )
        self.studio = StudioService(self.manifest, self.chunk_store, self.ai, self.wiki_reasoning, self.web_search)


_container_lock = threading.Lock()


@lru_cache(maxsize=1)
def _cached_container() -> AppContainer:
    return AppContainer(Settings.from_env())


def get_container() -> AppContainer:
    with _container_lock:
        return _cached_container()


get_container.cache_clear = _cached_container.cache_clear
