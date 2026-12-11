import io
import re
from pypdf import PdfReader
import tiktoken

CHUNK_SIZE    = 400   # tokens per chunk
CHUNK_OVERLAP = 50    # overlap between chunks

def extract_text(file_bytes: bytes, file_type: str) -> str:
    """Extract plain text from a file."""
    if file_type == "application/pdf":
        return extract_pdf(file_bytes)
    else:
        # Try UTF-8, fall back to latin-1
        try:
            return file_bytes.decode("utf-8")
        except UnicodeDecodeError:
            return file_bytes.decode("latin-1", errors="replace")

def extract_pdf(file_bytes: bytes) -> str:
    """Extract text from PDF bytes."""
    text_parts = []
    try:
        reader = PdfReader(io.BytesIO(file_bytes))
        for page_num, page in enumerate(reader.pages):
            try:
                text = page.extract_text()
                if text and text.strip():
                    text_parts.append(f"[Page {page_num + 1}]\n{text.strip()}")
            except Exception as e:
                print(f"Error extracting page {page_num + 1}: {e}")
    except Exception as e:
        print(f"PDF extraction error: {e}")

    return "\n\n".join(text_parts)

def clean_text(text: str) -> str:
    """Clean extracted text."""
    # Remove excessive whitespace
    text = re.sub(r'\n{3,}', '\n\n', text)
    text = re.sub(r' {2,}', ' ', text)
    # Remove non-printable characters
    text = re.sub(r'[^\x20-\x7E\n\t]', ' ', text)
    return text.strip()

def chunk_text(text: str, chunk_size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    """Split text into overlapping token-based chunks."""
    enc = tiktoken.get_encoding("cl100k_base")

    # Split into sentences first for cleaner breaks
    sentences = re.split(r'(?<=[.!?])\s+', text)

    chunks    = []
    current   = []
    current_len = 0

    for sentence in sentences:
        tokens = enc.encode(sentence)
        token_count = len(tokens)

        if current_len + token_count > chunk_size and current:
            # Save current chunk
            chunks.append(" ".join(current))

            # Keep overlap — roll back some sentences
            overlap_tokens = 0
            overlap_sents  = []
            for sent in reversed(current):
                t = len(enc.encode(sent))
                if overlap_tokens + t > overlap:
                    break
                overlap_sents.insert(0, sent)
                overlap_tokens += t

            current     = overlap_sents
            current_len = overlap_tokens

        current.append(sentence)
        current_len += token_count

    # Add the last chunk
    if current:
        chunks.append(" ".join(current))

    # Filter out very short chunks
    chunks = [c.strip() for c in chunks if len(c.strip()) > 50]

    return chunks

def extract_and_chunk(file_bytes: bytes, file_type: str) -> list[str]:
    """Full pipeline: extract → clean → chunk."""
    print(f"Extracting text from {file_type}...")
    raw_text = extract_text(file_bytes, file_type)

    if not raw_text.strip():
        print("Warning: no text extracted")
        return []

    print(f"Extracted {len(raw_text)} characters")
    clean = clean_text(raw_text)
    chunks = chunk_text(clean)
    print(f"Created {len(chunks)} chunks")
    return chunks
