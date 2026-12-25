import json
import logging
import math
import re
from collections import Counter
from pathlib import Path
from typing import Dict, List, Optional, Tuple
from urllib.parse import urlparse

from ..core.config import settings

logger = logging.getLogger("semantic_search")

# Curated semantic bridges linking common everyday words (absent from sign_language_data.json)
# to the closest existing canonical signs in the dictionary. Bridges are only indexed when
# the target canonical sign is present and playable.
SEMANTIC_CONCEPT_BRIDGES: Dict[str, List[str]] = {
    "CLINIC": ["hospital", "infirmary", "medical", "emergency", "healthcare", "ward"],
    "DOCTOR": ["physician", "surgeon", "medic", "pediatrician"],
    "NURSE": ["paramedic", "caregiver"],
    "HEALTH": ["healthy", "wellness", "fitness", "wellbeing", "illness", "sick"],
    "HELP - ME": ["help", "assist", "assistance", "aid", "support", "rescue", "favor"],
    "THANK YOU": ["thank", "thanks", "thankful", "grateful", "gratitude", "appreciate"],
    "HHAPPY": ["happy", "glad", "joy", "joyful", "cheerful", "delighted", "pleased"],
    "ENJOY": ["fun", "pleasant", "entertain"],
    "SAD": ["unhappy", "sorrow", "sorrowful", "depressed", "upset", "cry", "grief"],
    "FEEL": ["emotion", "feeling", "mood", "sense"],
    "LEARN": ["study", "studying", "studied", "education", "lesson", "knowledge"],
    "TEACH": ["teacher", "educate", "instruct", "tutor", "professor", "coach"],
    "SCHOOL": ["college", "university", "classroom", "academy", "campus"],
    "HEARING": ["hear", "listen", "listening", "sound", "audio", "ear"],
    "SPEAK": ["talk", "say", "utter", "voice", "pronounce", "speech"],
    "TALK": ["speak", "chat", "converse", "conversation", "discuss"],
    "TELL": ["inform", "notify", "announce", "explain"],
    "FRIEND": ["buddy", "pal", "companion", "mate", "friendship"],
    "HOME": ["family", "household", "residence", "dwelling"],
    "HOUSE": ["apartment", "flat", "building", "villa", "cottage"],
    "WORK": ["job", "career", "office", "duty", "labor", "occupation"],
    "EAT": ["food", "meal", "dine", "dining", "hungry", "lunch", "dinner", "breakfast"],
    "DRINK": ["thirsty", "beverage", "sip", "juice"],
    "SLEEP": ["tired", "sleepy", "nap", "rest", "slumber", "bedtime"],
    "WALK": ["stroll", "step", "pace", "hike"],
    "RUN": ["jog", "sprint", "dash", "rush"],
    "STOP": ["halt", "pause", "cease", "quit"],
    "GO": ["leave", "depart", "travel", "proceed"],
    "COME": ["arrive", "approach", "reach", "enter"],
    "GOOD": ["nice", "fine", "great", "excellent", "wonderful", "awesome", "amazing"],
    "BAD": ["poor", "terrible", "awful", "horrible", "wrong", "negative"],
    "BIG": ["large", "huge", "enormous", "giant", "massive"],
    "SMALL": ["little", "tiny", "mini", "miniature", "compact"],
    "CAR": ["automobile", "vehicle", "cab", "taxi", "sedan"],
    "BOOK": ["novel", "textbook", "magazine", "notebook", "journal"],
    "WATER": ["aqua", "liquid", "hydrate"],
    "MONEY": ["cash", "currency", "rupee", "dollar", "payment", "pay"],
    "LOVE": ["adore", "cherish", "affection"],
    "SORRY": ["apologize", "apology", "pardon", "excuse", "regret"],
    "PLEASE": ["kindly", "request"],
}


def _get_bigrams(s: str) -> set:
    s = s.lower()
    return {s[i : i + 2] for i in range(len(s) - 1)}


def dice_similarity(str1: str, str2: str) -> float:
    """Computes Sørensen–Dice coefficient similarity between two strings."""
    if str1.lower() == str2.lower():
        return 1.0
    if len(str1) < 2 or len(str2) < 2:
        return 0.0
    bg1 = _get_bigrams(str1)
    bg2 = _get_bigrams(str2)
    if not bg1 or not bg2:
        return 0.0
    intersection = len(bg1 & bg2)
    return (2.0 * intersection) / (len(bg1) + len(bg2))


def _simple_lemma(word: str) -> str:
    """Lightweight morphological stemmer for English query/dictionary tokens."""
    if len(word) <= 3:
        return word
    if word.endswith("ies") and len(word) > 4:
        return word[:-3] + "y"
    if word.endswith("ing") and len(word) > 5:
        stem = word[:-3]
        if len(stem) > 2 and stem[-1] == stem[-2]:
            return stem[:-1]
        return stem
    if word.endswith("ed") and len(word) > 4:
        return word[:-2]
    if word.endswith("es") and len(word) > 4:
        return word[:-2]
    if word.endswith("s") and not word.endswith("ss") and len(word) > 3:
        return word[:-1]
    return word


def _extract_features(term: str, include_ngrams: bool = True) -> Counter[str]:
    """
    Build weighted sparse feature counts combining word tokens, stemmed tokens,
    and optional boundary-padded character 3-grams for cosine similarity.
    """
    counts: Counter[str] = Counter()
    clean = " ".join(re.findall(r"[a-z0-9]+", term.lower()))
    if not clean:
        return counts

    counts[f"p:{clean}"] += 2.0
    for tok in clean.split():
        counts[f"w:{tok}"] += 3.0
        stem = _simple_lemma(tok)
        if stem != tok:
            counts[f"w:{stem}"] += 2.6

    if include_ngrams:
        joined = clean.replace(" ", "")
        if len(joined) >= 3:
            padded = f"#{joined}#"
            for i in range(len(padded) - 2):
                counts[f"c:{padded[i : i + 3]}"] += 0.5
    return counts


class SemanticSearchService:
    def __init__(self):
        self._model = None
        self._collection = None
        self._initialized = False
        self._fallback_words: Optional[List[str]] = None
        self._idf: Dict[str, float] = {}
        self._doc_vectors: List[Tuple[str, Dict[str, float]]] = []

    def _is_valid_url(self, url: object) -> bool:
        if not url or not isinstance(url, str):
            return False
        parsed = urlparse(url)
        return bool(parsed.scheme in ("http", "https") and parsed.netloc and parsed.path.endswith(".sigml"))

    def _get_fallback_words(self) -> List[str]:
        if self._fallback_words is not None:
            return self._fallback_words

        data_file = settings.DATA_DIR / settings.SIGN_LANGUAGE_DATA_FILE
        if data_file.exists():
            try:
                with open(data_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                self._fallback_words = [
                    k.strip().upper()
                    for k, v in data.items()
                    if isinstance(v, dict) and self._is_valid_url(v.get("s3_url"))
                ]
                return self._fallback_words
            except Exception as e:
                logger.warning(f"Failed to load words from {data_file}: {e}")

        words_file = settings.DATA_DIR / settings.WORDS_FILE
        if words_file.exists():
            try:
                with open(words_file, "r", encoding="utf-8") as f:
                    self._fallback_words = [line.strip().upper() for line in f if line.strip()]
                return self._fallback_words
            except Exception as e:
                logger.warning(f"Failed to load words from {words_file}: {e}")

        self._fallback_words = []
        return self._fallback_words

    def _build_cosine_index(self) -> None:
        """Build an in-memory per-term TF-IDF L2-normalized cosine similarity index."""
        data_file = settings.DATA_DIR / settings.SIGN_LANGUAGE_DATA_FILE
        raw_docs: List[Tuple[str, Counter[str]]] = []

        if data_file.exists():
            try:
                with open(data_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                for canonical_key, entry in data.items():
                    if not isinstance(entry, dict) or not self._is_valid_url(entry.get("s3_url")):
                        continue
                    canon_upper = canonical_key.strip().upper()
                    anchors = [str(a).strip() for a in entry.get("anchors", []) if str(a).strip()]
                    bridges = SEMANTIC_CONCEPT_BRIDGES.get(canon_upper, [])

                    # Index canonical name, each alias, and each concept bridge separately
                    # so cosine similarity is never diluted across unrelated aliases.
                    for term in [canon_upper, *anchors]:
                        feats = _extract_features(term, include_ngrams=True)
                        if feats:
                            raw_docs.append((canon_upper, feats))
                    for term in bridges:
                        feats = _extract_features(term, include_ngrams=True)
                        if feats:
                            raw_docs.append((canon_upper, feats))
            except Exception as e:
                logger.warning(f"Failed to build TF-IDF cosine index from {data_file}: {e}")

        if not raw_docs:
            for word in self._get_fallback_words():
                feats = _extract_features(word, include_ngrams=True)
                if feats:
                    raw_docs.append((word, feats))

        n_docs = len(raw_docs)
        if n_docs == 0:
            self._idf = {}
            self._doc_vectors = []
            return

        df: Counter[str] = Counter()
        for _, feats in raw_docs:
            for term in feats:
                df[term] += 1

        self._idf = {
            term: math.log((n_docs + 1.0) / (count + 1.0)) + 1.0
            for term, count in df.items()
        }

        doc_vectors: List[Tuple[str, Dict[str, float]]] = []
        for canon_upper, feats in raw_docs:
            vec: Dict[str, float] = {}
            norm_sq = 0.0
            for term, tf in feats.items():
                w = (1.0 + math.log(tf)) * self._idf.get(term, 1.0)
                vec[term] = w
                norm_sq += w * w
            norm = math.sqrt(norm_sq)
            if norm > 0.0:
                doc_vectors.append((canon_upper, {t: w / norm for t, w in vec.items()}))

        self._doc_vectors = doc_vectors
        logger.info("Initialized TF-IDF cosine similarity index with %d term vectors", len(self._doc_vectors))

    def initialize(self):
        if self._initialized:
            return

        self._get_fallback_words()
        self._build_cosine_index()
        self._initialized = True

    def _cosine_search(
        self, query: str, top_k: int, min_similarity: float
    ) -> List[Tuple[str, float]]:
        if not self._doc_vectors:
            return self._dice_search(query, top_k, min_similarity)

        q_feats = _extract_features(query, include_ngrams=True)
        if not q_feats:
            return []

        q_vec: Dict[str, float] = {}
        q_norm_sq = 0.0
        for term, tf in q_feats.items():
            idf = self._idf.get(term)
            if idf is None:
                continue
            w = (1.0 + math.log(tf)) * idf
            q_vec[term] = w
            q_norm_sq += w * w

        if q_norm_sq <= 0.0:
            return []

        q_norm = math.sqrt(q_norm_sq)
        q_unit = {t: w / q_norm for t, w in q_vec.items()}

        best_by_canonical: Dict[str, float] = {}
        for canon_upper, doc_vec in self._doc_vectors:
            sim = sum(qw * doc_vec[t] for t, qw in q_unit.items() if t in doc_vec)
            if sim >= min_similarity:
                score = round(float(sim), 4)
                if canon_upper not in best_by_canonical or score > best_by_canonical[canon_upper]:
                    best_by_canonical[canon_upper] = score

        ranked = sorted(best_by_canonical.items(), key=lambda x: x[1], reverse=True)
        return ranked[:top_k]

    def _dice_search(
        self, query: str, top_k: int, min_similarity: float
    ) -> List[Tuple[str, float]]:
        words = self._get_fallback_words()
        if not words:
            return []
        scored = []
        for w in words:
            score = dice_similarity(query, w)
            if score >= min_similarity:
                scored.append((w, round(score, 4)))
        scored.sort(key=lambda x: x[1], reverse=True)
        return scored[:top_k]

    def search(
        self, query: str, top_k: int = None, min_similarity: float = None
    ) -> List[Tuple[str, float]]:
        if not self._initialized:
            self.initialize()

        top_k = top_k or settings.SEMANTIC_SEARCH_TOP_K
        min_similarity = settings.SEMANTIC_SEARCH_MIN_SIMILARITY if min_similarity is None else min_similarity

        if self._model is None or self._collection is None or self._collection.count() == 0:
            return self._cosine_search(query, top_k, min_similarity)

        try:
            vec = self._model.encode([query.strip().lower()]).tolist()
            # Fetch extra candidates to account for deduplicating canonical signs and aliases
            query_limit = min(max(top_k * 4, 15), self._collection.count())
            results = self._collection.query(
                query_embeddings=vec,
                n_results=query_limit,
                include=["documents", "distances", "metadatas"],
            )

            if not results or not results.get("distances") or not results["distances"][0]:
                return []

            distances = results["distances"][0]
            metadatas = results.get("metadatas", [[]])[0]
            documents = results.get("documents", [[]])[0]

            # In ChromaDB cosine space, cosine distance = 1 - cosine_similarity.
            # Thus, cosine_similarity = 1.0 - distance.
            best_by_canonical: dict[str, float] = {}
            for dist, meta, doc in zip(distances, metadatas, documents):
                similarity = round(1.0 - float(dist), 4)
                if similarity < min_similarity:
                    continue

                canonical = meta.get("canonical_word") if meta else doc
                if not canonical:
                    canonical = doc

                canonical_upper = str(canonical).strip().upper()
                if canonical_upper not in best_by_canonical or similarity > best_by_canonical[canonical_upper]:
                    best_by_canonical[canonical_upper] = similarity

            ranked = sorted(best_by_canonical.items(), key=lambda x: x[1], reverse=True)
            return ranked[:top_k]
        except Exception as e:
            logger.warning(f"ChromaDB search failed: {e}, falling back to TF-IDF cosine search")
            return self._cosine_search(query, top_k, min_similarity)

    def find_similar_word(self, query: str) -> Optional[str]:
        results = self.search(query, top_k=1)
        if results:
            return results[0][0]
        return None


def build_embeddings(data_file: Optional[Path] = None, chroma_path: Optional[Path] = None):
    """
    Builds a reproducible, idempotent ChromaDB vector index from the sign language dictionary.
    Indexes only canonical signs and approved aliases that have verified, playable animation assets.
    """
    from urllib.parse import urlparse

    try:
        from sentence_transformers import SentenceTransformer
        import chromadb
    except ImportError as e:
        logger.error(f"Cannot build embeddings without sentence_transformers and chromadb: {e}")
        return

    data_file = data_file or settings.DATA_DIR / settings.SIGN_LANGUAGE_DATA_FILE
    chroma_path = chroma_path or Path(settings.CHROMA_DB_PATH)

    logger.info(f"Loading sign language data from '{data_file}'")
    with open(data_file, "r", encoding="utf-8") as f:
        data = json.load(f)

    def is_valid_playable_url(url: str) -> bool:
        if not url or not isinstance(url, str):
            return False
        parsed = urlparse(url)
        return bool(parsed.scheme in ("http", "https") and parsed.netloc and parsed.path.endswith(".sigml"))

    # Filter for entries with valid, playable animation assets
    playable_entries = {k: v for k, v in data.items() if is_valid_playable_url(v.get("s3_url", ""))}
    logger.info(
        f"Filtered {len(playable_entries)} playable sign entries from {len(data)} total records "
        f"({len(data) - len(playable_entries)} omitted due to missing/invalid URLs)"
    )

    ids: List[str] = []
    documents: List[str] = []
    metadatas: List[dict] = []

    for canonical_word, entry in playable_entries.items():
        canonical_clean = canonical_word.strip().upper()
        s3_url = entry["s3_url"]
        category = entry.get("category", "")
        anchors = entry.get("anchors", [])

        # 1. Canonical sign entry
        ids.append(f"canonical:{canonical_clean}")
        documents.append(canonical_clean.lower())
        metadatas.append({
            "canonical_word": canonical_clean,
            "source_type": "canonical",
            "s3_url": s3_url,
            "category": str(category),
            "anchors": ", ".join(anchors),
        })

        # 2. Approved alias entries
        for alias in anchors:
            alias_clean = alias.strip().upper()
            if alias_clean and alias_clean != canonical_clean:
                alias_id = f"alias:{canonical_clean}:{alias_clean}"
                if alias_id not in ids:
                    ids.append(alias_id)
                    documents.append(alias_clean.lower())
                    metadatas.append({
                        "canonical_word": canonical_clean,
                        "source_type": "alias",
                        "s3_url": s3_url,
                        "category": str(category),
                        "anchors": ", ".join(anchors),
                    })

    logger.info(f"Generated {len(documents)} searchable index records ({len(playable_entries)} canonical, {len(documents) - len(playable_entries)} approved aliases)")

    logger.info(f"Loading embedding model '{settings.EMBEDDING_MODEL}'...")
    model = SentenceTransformer(settings.EMBEDDING_MODEL)

    logger.info("Computing embeddings...")
    embeddings = model.encode(documents, show_progress_bar=True, batch_size=64).tolist()

    chroma_path.mkdir(parents=True, exist_ok=True)
    client = chromadb.PersistentClient(path=str(chroma_path))

    existing = [c.name for c in client.list_collections()]
    if settings.CHROMA_COLLECTION in existing:
        client.delete_collection(settings.CHROMA_COLLECTION)
        logger.info(f"Deleted old collection '{settings.CHROMA_COLLECTION}' for clean idempotent rebuild")

    collection = client.create_collection(
        name=settings.CHROMA_COLLECTION,
        metadata={"hnsw:space": "cosine"}
    )

    logger.info("Adding records to ChromaDB collection...")
    # Add in batches of 500 for robust client ingestion
    batch_size = 500
    for i in range(0, len(ids), batch_size):
        end = min(i + batch_size, len(ids))
        collection.add(
            ids=ids[i:end],
            documents=documents[i:end],
            embeddings=embeddings[i:end],
            metadatas=metadatas[i:end],
        )

    logger.info(f"Successfully built and verified ChromaDB index with {collection.count()} records at '{chroma_path}'")


semantic_search_service = SemanticSearchService()
