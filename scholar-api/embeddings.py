import asyncio
from openai import AsyncOpenAI

EMBEDDING_MODEL = "text-embedding-3-small"
BATCH_SIZE = 100  # embed up to 100 chunks at once

async def embed_texts(openai: AsyncOpenAI, texts: list[str]) -> list[list[float]]:
    """Embed a list of texts using OpenAI embeddings."""
    if not texts:
        return []

    response = await openai.embeddings.create(
        model=EMBEDDING_MODEL,
        input=texts,
    )
    return [item.embedding for item in response.data]

async def embed_chunks(openai: AsyncOpenAI, chunks: list[str]) -> list[list[float]]:
    """Embed chunks in batches to avoid rate limits."""
    all_embeddings = []

    for i in range(0, len(chunks), BATCH_SIZE):
        batch = chunks[i:i + BATCH_SIZE]
        print(f"Embedding batch {i // BATCH_SIZE + 1}/{(len(chunks) - 1) // BATCH_SIZE + 1} ({len(batch)} chunks)...")
        embeddings = await embed_texts(openai, batch)
        all_embeddings.extend(embeddings)

        # Small delay between batches to respect rate limits
        if i + BATCH_SIZE < len(chunks):
            await asyncio.sleep(0.5)

    return all_embeddings

async def embed_query(openai: AsyncOpenAI, query: str) -> list[float]:
    """Embed a single query string."""
    response = await openai.embeddings.create(
        model=EMBEDDING_MODEL,
        input=[query],
    )
    return response.data[0].embedding
