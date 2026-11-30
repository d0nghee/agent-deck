; Agent Deck 설치 화면.
; 설치 파일을 직접 실행하면 기본 설치 창 대신 콘솔 창에 진행률을 보여 준다(install-progress.ps1).
; 설치 자체는 화면 없이 진행하고, 끝나면 표시 파일을 만들어 콘솔 창에 알린다. 앱은 콘솔 창이 시작한다.
; /S 로 조용히 설치할 때는 아무 창도 띄우지 않는다.

!macro customInit
  ${IfNot} ${Silent}
    InitPluginsDir
    File /oname=$PLUGINSDIR\install-progress.ps1 "${BUILD_RESOURCES_DIR}\install-progress.ps1"
    Delete "$TEMP\agent-deck-install.done"
    System::Call 'kernel32::GetCurrentProcessId() i .r0'
    Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-progress.ps1" -Dir "$INSTDIR" -Temp "$PLUGINSDIR" -Done "$TEMP\agent-deck-install.done" -Exe "$INSTDIR\${APP_EXECUTABLE_FILENAME}" -InstallerPid $0 -Version "${VERSION}"'
    SetSilent silent
  ${EndIf}
!macroend

!macro customInstall
  ; 진행 화면을 띄운 설치였으면 끝났다고 알린다.
  ${If} ${FileExists} "$PLUGINSDIR\install-progress.ps1"
    FileOpen $0 "$TEMP\agent-deck-install.done" w
    FileClose $0
  ${EndIf}
!macroend
