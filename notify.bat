@echo off
REM Orbloop Task Notification
echo.
echo ============================================
echo   Orbloop Task Complete!
echo   Time: %date% %time%
echo   Message: %*
echo ============================================
echo.
powershell -Command "Add-Type -AssemblyName System.Windows.Forms; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,'Orbloop','%*','Info')" 2>/dev/null
