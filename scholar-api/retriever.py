from supabase import Client

async def retrieve_chunks(
    supabase: Client,
    query_embedding: list[float],
    user_id: str,
    document_id: str,
    match_count: int = 5,
) -> list[dict]:
    print(f"Retrieving chunks for doc: {document_id} | user: {user_id}")
    print(f"Embedding length: {len(query_embedding)}")

    try:
        # First check if chunks exist for this document
        check = supabase.table("document_chunks") \
            .select("id, chunk_index") \
            .eq("document_id", document_id) \
            .eq("user_id", user_id) \
            .execute()

        print(f"Chunks in DB for this doc: {len(check.data)}")

        if not check.data:
            print("WARNING: No chunks found in DB for this document!")
            return []

        # Check if embeddings exist
        check_embed = supabase.table("document_chunks") \
            .select("id") \
            .eq("document_id", document_id) \
            .not_.is_("embedding", "null") \
            .execute()

        print(f"Chunks with embeddings: {len(check_embed.data)}")

        if not check_embed.data:
            print("WARNING: Chunks exist but no embeddings stored!")
            return []

        # Run similarity search
        response = supabase.rpc("match_chunks", {
            "query_embedding":   query_embedding,
            "match_user_id":     user_id,
            "match_document_id": document_id,
            "match_count":       match_count,
        }).execute()

        chunks = response.data or []
        print(f"Retrieved {len(chunks)} chunks via similarity search")
        if chunks:
            print(f"Top similarity: {chunks[0].get('similarity', 'N/A'):.3f}")
        return chunks

    except Exception as e:
        print(f"Retrieval error: {type(e).__name__}: {e}")
        return []
