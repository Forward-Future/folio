; Included by electron-builder's Windows installer (build/installer.nsh is its default include).
;
; Windows' Default apps and Open with should offer Folio without changing the reader the user chose.
; Keep the PDF association in the macOS build settings only: electron-builder's Windows association
; macro also overwrites the default value of .pdf. Linux already registers application/pdf.
!define /ifndef FOLIO_SOFTWARE "Software"

; MUI's optional second checkbox leaves electron-builder's Run Folio option intact.
; Windows requires the reader to confirm their choice in Settings.
!ifndef BUILD_UNINSTALLER
!ifndef ONE_CLICK
  !define MUI_FINISHPAGE_SHOWREADME
  !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "Set Folio as my default PDF reader in Settings"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "OpenFolioDefaultApps"

  !macro defaultAppsLink OUT
    ${If} $installMode == "all"
      StrCpy ${OUT} "ms-settings:defaultapps?registeredAppMachine=Folio"
    ${Else}
      StrCpy ${OUT} "ms-settings:defaultapps?registeredAppUser=Folio"
    ${EndIf}
  !macroend

  !macro customHeader
    Function OpenFolioDefaultApps
      ${IfNot} ${Silent}
        !insertmacro defaultAppsLink $1
        ${StdUtils.ExecShellAsUser} $0 "$1" "open" ""
      ${EndIf}
    FunctionEnd
  !macroend
!endif
!endif

; Older installers registered a generic "PDF Document" handler. Remember whether it was ours before
; the old uninstaller removes it, so an existing choice of that handler still works after an upgrade.
!macro checkLegacyPdfHandler ROOT RESULT
  ReadRegStr $0 ${ROOT} "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ReadRegStr $1 ${ROOT} "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command" ""
  StrCpy ${RESULT} 0
  ${If} $0 != ""
    ${If} $1 == '$0\${APP_EXECUTABLE_FILENAME} "%1"'
    ${OrIf} $1 == '"$0\${APP_EXECUTABLE_FILENAME}" "%1"'
      StrCpy ${RESULT} 1
    ${EndIf}
  ${EndIf}
!macroend

!macro registerPdfHandler
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\Folio.PDF" "" "PDF Document"
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\Folio.PDF\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\Folio.PDF\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegNone SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\.pdf\OpenWithProgids" "Folio.PDF"
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Folio\Capabilities" "ApplicationName" "Folio"
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Folio\Capabilities" "ApplicationDescription" "Read, annotate, and sign PDF documents."
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Folio\Capabilities" "ApplicationIcon" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Folio\Capabilities\FileAssociations" ".pdf" "Folio.PDF"
  WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\RegisteredApplications" "Folio" "${FOLIO_SOFTWARE}\Folio\Capabilities"

  ${If} $installMode == "all"
    StrCpy $0 $legacyPdfMachine
  ${Else}
    StrCpy $0 $legacyPdfUser
  ${EndIf}
  ${If} $0 == 1
    WriteRegStr SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  ${EndIf}
!macroend

!macro unregisterPdfHandler
  DeleteRegValue SHELL_CONTEXT "${FOLIO_SOFTWARE}\RegisteredApplications" "Folio"
  DeleteRegKey SHELL_CONTEXT "${FOLIO_SOFTWARE}\Folio\Capabilities"
  DeleteRegKey /ifempty SHELL_CONTEXT "${FOLIO_SOFTWARE}\Folio"
  DeleteRegValue SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\.pdf\OpenWithProgids" "Folio.PDF"
  DeleteRegKey SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\Folio.PDF"
  ReadRegStr $0 SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
    DeleteRegValue SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command" ""
    DeleteRegKey /ifempty SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command"
    DeleteRegKey /ifempty SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open"
    DeleteRegKey /ifempty SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document\shell"
    DeleteRegKey /ifempty SHELL_CONTEXT "${FOLIO_SOFTWARE}\Classes\PDF Document"
  ${EndIf}
!macroend

; Restart uses --updated /S --force-run. Keep the old image from starting again while the
; uninstaller moves it aside. A write handle prevents execution, and sharing delete lets the
; uninstaller rename it. Windows releases the handle even if setup is interrupted.
!macro holdPreviousExecutable
  Var /GLOBAL previousExeHandle
  StrCpy $0 30
  ${Do}
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r1 ?e'
    Pop $2
    StrCpy $previousExeHandle $1
    ${If} $1 != -1
    ${OrIf} $2 != 32 ; ERROR_SHARING_VIOLATION while Folio is exiting
      ${ExitDo}
    ${EndIf}
    Sleep 100
    IntOp $0 $0 - 1
  ${LoopUntil} $0 == 0
!macroend

!macro customInit
  Var /GLOBAL legacyPdfUser
  Var /GLOBAL legacyPdfMachine
  !insertmacro checkLegacyPdfHandler HKCU $legacyPdfUser
  !insertmacro checkLegacyPdfHandler HKLM $legacyPdfMachine
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
  ${AndIf} ${isForceRun}
    ${IfNot} ${UAC_IsInnerInstance}
      Banner::show /NOUNLOAD /set 1030 "Folio will reopen when the update finishes." "Updating Folio"
    ${EndIf}
    !insertmacro holdPreviousExecutable
  ${EndIf}
!macroend

!macro customInstall
  !insertmacro registerPdfHandler
  ; Word files get Open with only. Opening one in Folio converts it to a PDF.
  WriteRegStr SHELL_CONTEXT "Software\Classes\Folio.WordDocument" "" "Word Document"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Folio.WordDocument\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Folio.WordDocument\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  WriteRegNone SHELL_CONTEXT "Software\Classes\.docx\OpenWithProgids" "Folio.WordDocument"
  WriteRegNone SHELL_CONTEXT "Software\Classes\.doc\OpenWithProgids" "Folio.WordDocument"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
  ${AndIf} ${isForceRun}
    ${If} $previousExeHandle != -1
      System::Call 'kernel32::CloseHandle(p $previousExeHandle)'
    ${EndIf}
    ; A kept Start menu shortcut can still point at a different copy.
    StrCpy $launchLink "$appExe"
    ${IfNot} ${UAC_IsInnerInstance}
      Banner::destroy
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  !insertmacro unregisterPdfHandler
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.docx\OpenWithProgids" "Folio.WordDocument"
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.doc\OpenWithProgids" "Folio.WordDocument"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Folio.WordDocument"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
