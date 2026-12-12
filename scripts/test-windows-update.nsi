; Run the same handoff as a silent update, using a disposable executable in NSIS's temp folder.
Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Folio update test"
OutFile "${OUTFILE}"
!include LogicLib.nsh
!define FOLIO_SOFTWARE "Software\FolioInstallerTest-$9"
!define INSTALL_REGISTRY_KEY "${FOLIO_SOFTWARE}\Install"
!include "..\build\installer.nsh"
!define APP_EXECUTABLE_FILENAME "Test Reader.exe"
Var installMode
Var legacyPdfMachine
Var legacyPdfUser

; Use the real finish callback, but never open Settings from the test.
!ifndef MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
  !error "The Default apps option must start unchecked."
!endif
!macro rejectLaunch OUT FILE VERB ARGS
  SetErrorLevel 17
  Quit
!macroend
!define StdUtils.ExecShellAsUser "!insertmacro rejectLaunch"
!insertmacro customHeader

!macro expectValue KEY NAME VALUE CODE
  ReadRegStr $R2 HKCU "${FOLIO_SOFTWARE}\${KEY}" "${NAME}"
  ${If} $R2 != '${VALUE}'
    SetErrorLevel ${CODE}
    Goto cleanup
  ${EndIf}
!macroend

Section
  Call "${MUI_FINISHPAGE_SHOWREADME_FUNCTION}"
  StrCpy $installMode "CurrentUser"
  !insertmacro defaultAppsLink $0
  ${If} $0 != "ms-settings:defaultapps?registeredAppUser=Folio"
    SetErrorLevel 18
    Quit
  ${EndIf}
  StrCpy $installMode "all"
  !insertmacro defaultAppsLink $0
  ${If} $0 != "ms-settings:defaultapps?registeredAppMachine=Folio"
    SetErrorLevel 19
    Quit
  ${EndIf}

  InitPluginsDir
  StrCpy $INSTDIR "$PLUGINSDIR\Installed Reader"
  CreateDirectory "$INSTDIR"
  StrCpy $R0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  CopyFiles /SILENT "$SYSDIR\cmd.exe" "$R0"
  nsExec::Exec '"$R0" /d /c exit 11'
  Pop $R1
  ${If} $R1 != 11
    SetErrorLevel 1
    Quit
  ${EndIf}

  !insertmacro holdPreviousExecutable
  nsExec::Exec '"$R0" /d /c exit 11'
  Pop $R1
  ${If} $R1 != "error"
    SetErrorLevel 2
    Quit
  ${EndIf}

  ; electron-builder renames the old file before extracting its replacement at the same path.
  ClearErrors
  Rename "$R0" "$PLUGINSDIR\old.exe"
  IfErrors 0 +3
    SetErrorLevel 3
    Quit
  CopyFiles /SILENT "$SYSDIR\cmd.exe" "$R0"
  nsExec::Exec '"$R0" /d /c exit 12'
  Pop $R1
  ${If} $R1 != 12
    SetErrorLevel 4
    Quit
  ${EndIf}
  System::Call 'kernel32::CloseHandle(p $previousExeHandle)'
  ; Keep the real file associations untouched. Exercise the installer against a disposable HKCU tree.
  SetShellVarContext current
  System::Call 'kernel32::GetCurrentProcessId() i.r9'
  StrCpy $installMode "CurrentUser"
  WriteRegStr HKCU "${FOLIO_SOFTWARE}\Classes\.pdf" "" "Other.Reader"
  WriteRegStr HKCU "${FOLIO_SOFTWARE}\RegisteredApplications" "Other" "OtherCapabilities"
  WriteRegStr HKCU "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command" "" "other.exe"
  !insertmacro checkLegacyPdfHandler HKCU $legacyPdfUser
  !insertmacro registerPdfHandler
  !insertmacro expectValue "RegisteredApplications" "Folio" "${FOLIO_SOFTWARE}\Folio\Capabilities" 5
  !insertmacro expectValue "Folio\Capabilities\FileAssociations" ".pdf" "Folio.PDF" 6
  !insertmacro expectValue "Classes\Folio.PDF\shell\open\command" "" '"$R0" "%1"' 7
  !insertmacro expectValue "Classes\.pdf" "" "Other.Reader" 8
  !insertmacro unregisterPdfHandler
  !insertmacro expectValue "RegisteredApplications" "Folio" "" 9
  !insertmacro expectValue "Folio\Capabilities\FileAssociations" ".pdf" "" 10
  !insertmacro expectValue "Classes\Folio.PDF\shell\open\command" "" "" 11
  !insertmacro expectValue "Classes\.pdf" "" "Other.Reader" 12
  !insertmacro expectValue "RegisteredApplications" "Other" "OtherCapabilities" 13
  !insertmacro expectValue "Classes\PDF Document\shell\open\command" "" "other.exe" 14

  ; An earlier Folio was selected. Simulate its uninstaller removing the handler during an upgrade.
  WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${FOLIO_SOFTWARE}\Classes\PDF Document\shell\open\command" "" '$R0 "%1"'
  !insertmacro checkLegacyPdfHandler HKCU $legacyPdfMachine
  DeleteRegKey HKCU "${FOLIO_SOFTWARE}\Classes\PDF Document"
  StrCpy $installMode "all"
  !insertmacro registerPdfHandler
  !insertmacro expectValue "Classes\PDF Document\shell\open\command" "" '"$R0" "%1"' 15
  !insertmacro unregisterPdfHandler
  !insertmacro expectValue "Classes\PDF Document\shell\open\command" "" "" 16

  SetErrorLevel 0
  cleanup:
  DeleteRegKey HKCU "${FOLIO_SOFTWARE}"
SectionEnd
