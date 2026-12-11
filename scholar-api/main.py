from fastapi import FastAPI, HTTPException, Depends, UploadFile, File, Header
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import Optional
import asyncio
import json
import os

from dotenv import load_dotenv
load_dotenv()

from supabase import create_client, Client
from openai import AsyncOpenAI

from chunker import extract_and_chunk
from embeddings import embed_chunks, embed_query
from retriever import retrieve_chunks

# ── Clients ───────────────────────────────────────────
supabase: Client = create_client(
    os.getenv("SUPABASE_URL", ""),
    os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
)
openai = AsyncOpenAI(api_key=os.getenv("OPENAI_API_KEY", ""))

# ── App ───────────────────────────────────────────────
app = FastAPI(title="Scholar API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── Auth ──────────────────────────────────────────────
async def get_user(authorization: str = Header(...)):
    token = authorization.replace("Bearer ", "").strip()
    if not token:
        raise HTTPException(status_code=401, detail="No auth token")
    try:
        response = supabase.auth.get_user(token)
        if not response.user:
            raise HTTPException(status_code=401, detail="Invalid session")
        return response.user
    except Exception as e:
        raise HTTPException(status_code=401, detail=str(e))

# ── Health ────────────────────────────────────────────
@app.get("/health")
def health():
    return {"ok": True, "service": "scholar-api"}

# ── Process document (chunk + embed) ─────────────────
class ProcessRequest(BaseModel):
    document_id: str
    file_path: str
    file_type: str

@app.post("/process")
async def process_document(req: ProcessRequest, user=Depends(get_user)):
    print(f"Processing document: {req.document_id}")

    try:
        # 1. Download file from Supabase Storage
        print(f"Downloading: {req.file_path}")
        response = supabase.storage.from_("documents").download(req.file_path)
        file_bytes = response

        # 2. Extract text and chunk it
        print("Extracting and chunking...")
        chunks = extract_and_chunk(file_bytes, req.file_type)
        print(f"Got {len(chunks)} chunks")

        if not chunks:
            raise HTTPException(status_code=400, detail="No text could be extracted")

        # 3. Embed all chunks
        print("Embedding chunks...")
        embedded = await embed_chunks(openai, chunks)

        # 4. Delete old chunks for this document
        supabase.table("document_chunks").delete().eq("document_id", req.document_id).execute()

        # 5. Insert new chunks with embeddings
        rows = [
            {
                "document_id": req.document_id,
                "user_id":     user.id,
                "content":     chunk,
                "chunk_index": i,
                "embedding":   embedding,
            }
            for i, (chunk, embedding) in enumerate(zip(chunks, embedded))
        ]

        # Insert in batches of 50
        print(f"Inserting {len(rows)} chunks into document_chunks...")
        for i in range(0, len(rows), 50):
            batch = rows[i:i+50]
            result = supabase.table("document_chunks").insert(batch).execute()
            print(f"Batch {i//50+1}: inserted {len(result.data) if result.data else 0} rows")

        # Verify
        verify = supabase.table("document_chunks").select("id").eq("document_id", req.document_id).execute()
        print(f"Verified: {len(verify.data)} chunks in DB for doc {req.document_id}")

        # 6. Update document status
        supabase.table("documents").update({
            "status":      "ready",
            "chunk_count": len(chunks)
        }).eq("id", req.document_id).execute()

        print(f"Done! {len(chunks)} chunks embedded and saved")
        return {"ok": True, "chunks": len(chunks)}

    except Exception as e:
        print(f"Processing error: {e}")
        supabase.table("documents").update({"status": "error"}).eq("id", req.document_id).execute()
        raise HTTPException(status_code=500, detail=str(e))


# ── RAG Chat ──────────────────────────────────────────
class ChatMessage(BaseModel):
    role: str
    content: str

class ChatRequest(BaseModel):
    messages: list[ChatMessage]
    document_id: str
    document_title: Optional[str] = ""

@app.post("/rag-chat")
async def rag_chat(req: ChatRequest, user=Depends(get_user)):
    # Get the latest user question
    question = next(
        (m.content for m in reversed(req.messages) if m.role == "user"),
        ""
    )
    if not question:
        raise HTTPException(status_code=400, detail="No question found")

    print(f"RAG chat: '{question[:60]}...' | doc: {req.document_id}")

    try:
        # 1. Embed the question
        query_embedding = await embed_query(openai, question)

        # 2. Retrieve relevant chunks
        chunks = await retrieve_chunks(
            supabase,
            query_embedding,
            user_id=user.id,
            document_id=req.document_id,
            match_count=5
        )

        if not chunks:
            context = "No relevant content found in the document."
        else:
            context = "\n\n---\n\n".join([c["content"] for c in chunks])
            print(f"Retrieved {len(chunks)} chunks, {len(context)} chars of context")

        # 3. Build prompt with context
        system_prompt = f"""You are a study assistant for university students.
The student is studying: "{req.document_title}"

Answer the student's question using ONLY the context below from their document.
If the answer is not in the context, say "I couldn't find that in your document."
Be clear, concise, and accurate.

DOCUMENT CONTEXT:
---
{context}
---"""

        messages = [{"role": "system", "content": system_prompt}]
        for m in req.messages:
            messages.append({"role": m.role, "content": m.content})

        # 4. Stream response from GPT-4o
        async def stream():
            try:
                response = await openai.chat.completions.create(
                    model="gpt-4o",
                    messages=messages,
                    max_tokens=1024,
                    stream=True,
                )
                async for chunk in response:
                    delta = chunk.choices[0].delta.content
                    if delta:
                        yield f"data: {json.dumps({'token': delta})}\n\n"

                # Send sources
                if chunks:
                    sources = [f"Chunk {c['chunk_index'] + 1}" for c in chunks[:3]]
                    yield f"data: {json.dumps({'sources': sources})}\n\n"

                yield "data: [DONE]\n\n"
            except Exception as e:
                yield f"data: {json.dumps({'error': str(e)})}\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream")

    except Exception as e:
        print(f"RAG chat error: {e}")
        raise HTTPException(status_code=500, detail=str(e))
