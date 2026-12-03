@echo off
cd /d "%~dp0"
where python >nul 2>nul
if errorlevel 1 (
  echo Python is required. Install it from https://www.python.org/downloads/
  pause
  exit /b 1
)
python -c "import pymupdf" 2>nul
if errorlevel 1 (
  echo Installing PyMuPDF for PDF import...
  python -m pip install pymupdf
)
REM OCR fallback for scanned PDFs (Muse-Spark via opencode, no GPU).
REM Runs in its own window; close it to stop the OCR service.
start "ReChord OCR (port 8766)" cmd /c "cd /d "%~dp0..\Unlimited-OCR" && python -u ocr_service_musespark.py"
start "" http://127.0.0.1:8765
python server.py
pause
