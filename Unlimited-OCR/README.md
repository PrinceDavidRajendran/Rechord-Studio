# ReChord OCR service (Muse-Spark, no GPU)

`ocr_service_musespark.py` — micro-service on **127.0.0.1:8766** that
transcribes scanned/image-only chord-chart PDFs via your opencode
subscription (`opencode-go/muse-spark-1.3-contributor`, with cheap
fallbacks). The transcription engine lives in
`../chordsheet/musespark_ocr.py`.

Run it with plain system Python (needs `pymupdf` + `Pillow`):

    python -u ocr_service_musespark.py

or via `../chordsheet/start-ocr.bat` (and `../chordsheet/start.bat`
launches it automatically alongside the main server).

Same HTTP API the app expects:

    GET  /health     -> {ok, model_loaded, device, model}
    POST /ocr        -> PDF bytes in, {"pages": [...], "ocr": true} out (sync)
    POST /ocr-async  -> {job} immediately; poll GET /ocr-job?id=
    DELETE /ocr-job?id= -> forget a finished job
