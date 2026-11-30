; Agent Deck 설치 화면.
; 설치 파일을 직접 실행하면 기본 설치 창 대신 콘솔 창에 진행률을 보여 준다(install-progress.ps1).
; 설치 자체는 화면 없이 진행하고, 끝나면 표시 파일을 만들어 콘솔 창에 알린다. 앱은 콘솔 창이 시작한다.
; /S 로 조용히 설치할 때는 아무 창도 띄우지 않는다.

!ifndef AD_POWERSHELL
  !define AD_POWERSHELL "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
!endif

!macro customInit
  ${IfNot} ${Silent}
    InitPluginsDir
    File /oname=$PLUGINSDIR\install-progress.ps1 "${BUILD_RESOURCES_DIR}\install-progress.ps1"
    Delete "$TEMP\agent-deck-install.done"
    Delete "$TEMP\agent-deck-install.ready"
    Delete "$TEMP\agent-deck-install.skip"
    System::Call 'kernel32::GetCurrentProcessId() i .r0'
    Exec '"${AD_POWERSHELL}" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-progress.ps1" -Dir "$INSTDIR" -Temp "$PLUGINSDIR" -Done "$TEMP\agent-deck-install.done" -Ready "$TEMP\agent-deck-install.ready" -Skip "$TEMP\agent-deck-install.skip" -Exe "$INSTDIR\${APP_EXECUTABLE_FILENAME}" -InstallerPid $0 -Version "${VERSION}"'
    ; 진행 화면이 실제로 떴는지 기다려 본다(최대 5초). 화면은 뜨자마자 ready 파일을 만든다.
    ; 백신이나 정책이 PowerShell을 막는 PC에서는 뜨지 않는다. 그때는 기본 설치 창으로 그대로 설치한다.
    StrCpy $1 0
    ${Do}
      ${If} ${FileExists} "$TEMP\agent-deck-install.ready"
        ${ExitDo}
      ${EndIf}
      Sleep 200
      IntOp $1 $1 + 1
    ${LoopUntil} $1 >= 25
    ${If} ${FileExists} "$TEMP\agent-deck-install.ready"
      Delete "$TEMP\agent-deck-install.ready"
      SetSilent silent
    ${Else}
      ; 늦게라도 뜨면 바로 닫히도록 알리고, 설치가 끝났다는 표시도 만들지 않게 한다.
      FileOpen $1 "$TEMP\agent-deck-install.skip" w
      FileClose $1
      Delete "$PLUGINSDIR\install-progress.ps1"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  ; 진행 화면을 띄운 설치였으면 끝났다고 알린다.
  ${If} ${FileExists} "$PLUGINSDIR\install-progress.ps1"
    FileOpen $0 "$TEMP\agent-deck-install.done" w
    FileClose $0
  ${EndIf}
!macroend
