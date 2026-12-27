@echo off
setlocal
set "SOURCE=%~dp0painter\msfs_glb_project.py"
if not exist "%SOURCE%" (
    echo The plugin file is missing. Extract the whole zip file first, then start this from the extracted folder.
    pause
    exit /b 1
)
rem The Documents folder can be somewhere else, e.g. in OneDrive
for /f "usebackq delims=" %%D in (`powershell -NoProfile -Command "[Environment]::GetFolderPath('MyDocuments')"`) do set "DOCS=%%D"
set "TARGET=%DOCS%\Adobe\Adobe Substance 3D Painter\python\plugins"
if not exist "%TARGET%" mkdir "%TARGET%"
copy /y "%SOURCE%" "%TARGET%\" >nul
if errorlevel 1 (
    echo Could not copy the plugin to "%TARGET%".
    pause
    exit /b 1
)
echo Installed in "%TARGET%".
echo Now start Substance 3D Painter and enable msfs_glb_project in the Python menu.
pause
