 @echo off
cd /d "%~dp0"
rem Trust the Windows certificate store (antivirus HTTPS scanning / company proxy certificates).
set NODE_USE_SYSTEM_CA=1
if exist "%~dp0ca-bundle.pem" set NODE_EXTRA_CA_CERTS=%~dp0ca-bundle.pem
start "" http://localhost:4545
node server.js
