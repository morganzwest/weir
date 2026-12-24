# Weir's built-in embedding model (D-318): intfloat/multilingual-e5-small (MIT licence) served by
# Hugging Face Text Embeddings Inference on CPU. The model is downloaded at build time at a pinned
# revision and baked into the image, so the running container needs no internet and no token.
# Internal only: no published port; the engine and console reach it at http://embeddings:80.

ARG TEI_VERSION=1.9
ARG MODEL_ID=intfloat/multilingual-e5-small
ARG MODEL_REVISION=614241f622f53c4eeff9890bdc4f31cfecc418b3

# The model files are the same on every processor, so they download on the builder's own.
FROM --platform=$BUILDPLATFORM python:3.12-slim AS model
ARG MODEL_ID
ARG MODEL_REVISION
RUN pip install --no-cache-dir "huggingface_hub==0.36.0"
RUN hf download "${MODEL_ID}" --revision "${MODEL_REVISION}" --local-dir /model \
      --include config.json model.safetensors modules.json sentence_bert_config.json \
        sentencepiece.bpe.model special_tokens_map.json tokenizer.json tokenizer_config.json \
        "1_Pooling/*" \
  && rm -rf /model/.cache

# TEI publishes one image per processor rather than one multi-platform image (SH3.3): x86 uses Intel
# MKL, ARM does not. TARGETARCH picks the stage; the other one is never pulled.
FROM ghcr.io/huggingface/text-embeddings-inference:cpu-${TEI_VERSION} AS tei-amd64
FROM ghcr.io/huggingface/text-embeddings-inference:cpu-arm64-${TEI_VERSION} AS tei-arm64

FROM tei-${TARGETARCH}
# The TEI base image lags Debian security updates; take them here so Trivy's critical gate passes
# on fixes rather than exceptions (2026-12-13: libbrotli1, perl-base).
RUN apt-get update   && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends   && rm -rf /var/lib/apt/lists/*
COPY --from=model /model /model
ENV HF_HUB_OFFLINE=1 \
    OMP_NUM_THREADS=2 \
    MKL_NUM_THREADS=2
# Small batches and one tokeniser worker keep memory near 1 GB (measured: about 2.5 GB with the
# defaults). 32 inputs per request matches LOCAL_EMBEDDING_BATCH in @weir/knowledge.
CMD ["--model-id", "/model", "--port", "80", "--max-batch-tokens", "4096", \
     "--max-client-batch-size", "32", "--tokenization-workers", "1", "--auto-truncate"]
