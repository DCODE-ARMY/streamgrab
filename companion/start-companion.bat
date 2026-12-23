@echo off
title StreamGrab Native Companion (yt-dlp + ffmpeg)
echo Updating yt-dlp (with pycryptodomex extras for parallel AES-128 HLS resume)...
python -m pip install -U "yt-dlp[default]"
python "%~dp0server.py"
pause
