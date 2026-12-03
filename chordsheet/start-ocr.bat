@echo off
REM Muse-Spark OCR service for ReChord's scanned-PDF fallback (no GPU needed).
REM Uses your opencode subscription: opencode-go/muse-spark-1.3-contributor.
REM Keep this window open while using OCR in ReChord, or launch it from start.bat.
cd /d "%~dp0..\Unlimited-OCR"
python -u ocr_service_musespark.py
pause
