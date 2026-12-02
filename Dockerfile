FROM python:3.11-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends tesseract-ocr poppler-utils ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . /app

ENV HOST=0.0.0.0
ENV PORT=8788
ENV PUBLIC_MODE=true

EXPOSE 8788
CMD ["python3", "server.py"]
