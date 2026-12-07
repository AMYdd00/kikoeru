@echo off
schtasks /End /TN "Kikoeru Translate Helper" >nul 2>&1
schtasks /Delete /TN "Kikoeru Translate Helper" /F
pause
