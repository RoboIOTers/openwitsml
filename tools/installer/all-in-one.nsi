; OpenWITSML all-in-one setup: one download that carries the three installers and runs the ticked ones.
;
;   OpenWITSML                  the client itself
;   OpenWITSML Practice Store   a local WITSML store to practise with
;   OpenWITSML Rig Simulator    a drilling rig over ETP 1.2 and a WITS0 feed
;
; All three are ticked by default; the components page lets the user keep only what they want.
; Each program is installed by its own installer, run silently, so each keeps its own entry in
; "Installed apps", its own uninstaller, and (the client) its own updates. This setup installs nothing
; of its own and needs no administrator rights.
;
; Built by tools/bundle-all.mjs, which passes: VERSION, OUTFILE, ICON, APP_SETUP, STORE_SETUP, SIM_SETUP.
;
; Unattended:  setup.exe /S                        everything
;              setup.exe /S /COMPONENTS=app,sim    only the named ones (app, store, sim)
; The exit code is 0 when every chosen program installed, 1 otherwise. A program that is open is
; closed by its installer; with the pages shown, the user is asked first.

Unicode true
ManifestDPIAware true
RequestExecutionLevel user
; The three installers inside are already compressed.
SetCompress off

!include MUI2.nsh
!include Sections.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include WordFunc.nsh

!define PUBLISHER "OpenWITSML contributors"
!define APP_NAME "OpenWITSML"
!define STORE_NAME "OpenWITSML Practice Store"
!define SIM_NAME "OpenWITSML Rig Simulator"

Name "OpenWITSML ${VERSION}"
OutFile "${OUTFILE}"
BrandingText "OpenWITSML ${VERSION}"
ShowInstDetails show
SpaceTexts none

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "OpenWITSML"
VIAddVersionKey "FileDescription" "OpenWITSML setup: client, Practice Store and Rig Simulator"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Apache-2.0"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

Var Failed
Var Done
; What is on this PC already: "" (nothing), or the installed version, per program.
Var HaveApp
Var HaveStore
Var HaveSim
; 1 when at least one ticked program is an older version that this setup upgrades.
Var Upgrading
Var WelcomeText

!define MUI_ICON "${ICON}"
!define MUI_ABORTWARNING

!define MUI_WELCOMEPAGE_TITLE "OpenWITSML ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "$WelcomeText"
!insertmacro MUI_PAGE_WELCOME

!define MUI_PAGE_HEADER_TEXT "Choose what to install"
!define MUI_PAGE_HEADER_SUBTEXT "Everything is ticked. Untick what you do not want."
!define MUI_COMPONENTSPAGE_TEXT_TOP "On a rig PC that talks to a real store you only need OpenWITSML. The other two are for practising."
!define MUI_COMPONENTSPAGE_TEXT_COMPLIST "Programs:"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ComponentsShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE ComponentsLeave
!insertmacro MUI_PAGE_COMPONENTS

!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "Done"
!define MUI_FINISHPAGE_TEXT "The programs are in the Start menu and on the desktop. Anything upgraded kept its connections, jobs and settings. Each program can be removed on its own from Windows Settings, Installed apps."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open what was installed"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenInstalled
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_LANGUAGE "English"

; Unpacks one installer, runs it silently and notes the result. HAVE is the version already
; installed ("" for none): the program's own installer then replaces it in place, keeping its data.
!macro RunSetup TITLE FILE SOURCE HAVE
  ${If} ${HAVE} == ""
    DetailPrint "Installing ${TITLE} ${VERSION} ..."
  ${ElseIf} ${HAVE} == "${VERSION}"
    DetailPrint "Repairing ${TITLE} ${VERSION} ..."
  ${Else}
    DetailPrint "Upgrading ${TITLE} from ${HAVE} to ${VERSION} (data and settings kept) ..."
  ${EndIf}
  SetDetailsPrint none
  File "/oname=$PLUGINSDIR\${FILE}" "${SOURCE}"
  SetDetailsPrint both
  ClearErrors
  ExecWait '"$PLUGINSDIR\${FILE}" /S' $0
  ${If} ${Errors}
    StrCpy $0 "could not be started"
  ${EndIf}
  SetDetailsPrint none
  Delete "$PLUGINSDIR\${FILE}"
  SetDetailsPrint both
  ${If} $0 == 0
    ${If} ${HAVE} == ""
      DetailPrint "${TITLE}: installed."
    ${Else}
      DetailPrint "${TITLE}: now ${VERSION}."
    ${EndIf}
    StrCpy $Done "$Done|${TITLE}|"
  ${Else}
    DetailPrint "${TITLE}: NOT installed (its installer returned $0)."
    StrCpy $Failed "$Failed$\r$\n   ${TITLE} (installer returned $0)"
  ${EndIf}
!macroend

Section "OpenWITSML" SEC_APP
  !insertmacro RunSetup "${APP_NAME}" "openwitsml-setup.exe" "${APP_SETUP}" $HaveApp
SectionEnd

Section "Practice Store" SEC_STORE
  !insertmacro RunSetup "${STORE_NAME}" "practice-store-setup.exe" "${STORE_SETUP}" $HaveStore
SectionEnd

Section "Rig Simulator" SEC_SIM
  !insertmacro RunSetup "${SIM_NAME}" "rig-simulator-setup.exe" "${SIM_SETUP}" $HaveSim
SectionEnd

Section "-result"
  ${If} $Failed != ""
    SetErrorLevel 1
    MessageBox MB_OK|MB_ICONEXCLAMATION "Not everything was installed:$\r$\n$Failed$\r$\n$\r$\nClose the program if it is open and run this setup again, or use that program's own installer." /SD IDOK
  ${EndIf}
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_APP} "The WITSML client: browse, view, edit and sync WITSML stores, WITS0 in and out, ETP live data. This is the only one a real job needs."
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_STORE} "For practising: installs and looks after a WITSML store on this PC (PDS WITSMLstudio Store), with sample wells. Installing the store itself later asks for administrator rights."
  !insertmacro MUI_DESCRIPTION_TEXT ${SEC_SIM} "For practising: a drilling rig that sends live data over ETP 1.2 and a WITS0 feed, so there is something to watch and to sync."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; Ticks section SEC when NAME is in the comma-wrapped list in $R1.
!macro TickIfNamed NAME SEC
  ${WordFind} "$R1" ",${NAME}," "E+1{" $R2
  ${IfNot} ${Errors}
    !insertmacro SelectSection ${SEC}
  ${EndIf}
!macroend

; Reads the version a program's own installer recorded (per-user install), "" when it is not installed.
!macro ReadInstalled NAME VAR
  ReadRegStr ${VAR} HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NAME}" "DisplayVersion"
!macroend

; Names a section after what will happen to it: install, upgrade from x, repair, or skip (newer there).
!macro LabelSection SEC LABEL HAVE
  ${If} ${HAVE} == ""
    SectionSetText ${SEC} "${LABEL}"
  ${ElseIf} ${HAVE} == "${VERSION}"
    SectionSetText ${SEC} "${LABEL}  (${VERSION} installed: repair)"
  ${Else}
    ${VersionCompare} "${HAVE}" "${VERSION}" $R6
    ${If} $R6 == 2
      SectionSetText ${SEC} "${LABEL}  (upgrade ${HAVE} to ${VERSION})"
      StrCpy $Upgrading 1
    ${Else}
      SectionSetText ${SEC} "${LABEL}  (newer ${HAVE} installed: skipped)"
      !insertmacro UnselectSection ${SEC}
    ${EndIf}
  ${EndIf}
!macroend

Function .onInit
  InitPluginsDir
  StrCpy $Failed ""
  StrCpy $Done ""
  StrCpy $Upgrading 0
  !insertmacro ReadInstalled "${APP_NAME}" $HaveApp
  !insertmacro ReadInstalled "${STORE_NAME}" $HaveStore
  !insertmacro ReadInstalled "${SIM_NAME}" $HaveSim
  !insertmacro LabelSection ${SEC_APP} "OpenWITSML" $HaveApp
  !insertmacro LabelSection ${SEC_STORE} "Practice Store" $HaveStore
  !insertmacro LabelSection ${SEC_SIM} "Rig Simulator" $HaveSim
  ${If} $Upgrading == 1
    StrCpy $WelcomeText "An older OpenWITSML is on this computer. This setup upgrades it to ${VERSION}.$\r$\n$\r$\nYour stores, sync jobs, checkpoints, users and settings are kept: they live in your user profile, apart from the programs, and an upgrade only replaces the programs.$\r$\n$\r$\nThe next page shows what is upgraded, repaired or newly installed. Open programs are closed first; a sync job running inside OpenWITSML starts again when it is reopened."
  ${Else}
    StrCpy $WelcomeText "This sets up OpenWITSML and the two programs for trying it without a rig:$\r$\n$\r$\n  -  OpenWITSML, the WITSML client$\r$\n  -  Practice Store, a WITSML store on this PC$\r$\n  -  Rig Simulator, a rig sending live data$\r$\n$\r$\nAll three are installed unless you untick some on the next page. They are installed for your Windows user only; no administrator rights are needed."
  ${EndIf}
  ; /COMPONENTS=app,store,sim : only these.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/COMPONENTS=" $R1
  ${IfNot} ${Errors}
    StrCpy $R1 ",$R1,"
    !insertmacro UnselectSection ${SEC_APP}
    !insertmacro UnselectSection ${SEC_STORE}
    !insertmacro UnselectSection ${SEC_SIM}
    !insertmacro TickIfNamed "app" ${SEC_APP}
    !insertmacro TickIfNamed "store" ${SEC_STORE}
    !insertmacro TickIfNamed "sim" ${SEC_SIM}
    ${IfNot} ${SectionIsSelected} ${SEC_APP}
    ${AndIfNot} ${SectionIsSelected} ${SEC_STORE}
    ${AndIfNot} ${SectionIsSelected} ${SEC_SIM}
      MessageBox MB_OK|MB_ICONSTOP "/COMPONENTS= takes app, store and sim, separated by commas." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd

; Adds TITLE to $R4 when its section is ticked and the program is open: its installer closes it.
!macro NoteIfOpen SEC TITLE EXE
  ${If} ${SectionIsSelected} ${SEC}
    nsExec::Exec 'cmd.exe /c tasklist /NH /FO CSV /FI "IMAGENAME eq ${EXE}" | find /I "${EXE}"'
    Pop $R5
    ${If} $R5 == 0
      StrCpy $R4 "$R4$\r$\n   ${TITLE}"
    ${EndIf}
  ${EndIf}
!macroend

; The button says what will happen.
Function ComponentsShow
  GetDlgItem $R7 $HWNDPARENT 1
  ${If} $Upgrading == 1
    SendMessage $R7 ${WM_SETTEXT} 0 "STR:&Upgrade"
  ${Else}
    SendMessage $R7 ${WM_SETTEXT} 0 "STR:&Install"
  ${EndIf}
FunctionEnd

Function ComponentsLeave
  ${IfNot} ${SectionIsSelected} ${SEC_APP}
  ${AndIfNot} ${SectionIsSelected} ${SEC_STORE}
  ${AndIfNot} ${SectionIsSelected} ${SEC_SIM}
    MessageBox MB_OK|MB_ICONINFORMATION "Tick at least one program."
    Abort
  ${EndIf}
  StrCpy $R4 ""
  !insertmacro NoteIfOpen ${SEC_APP} "${APP_NAME}" "OpenWITSML.exe"
  !insertmacro NoteIfOpen ${SEC_STORE} "${STORE_NAME}" "OpenWITSML-Practice-Store.exe"
  !insertmacro NoteIfOpen ${SEC_SIM} "${SIM_NAME}" "OpenWITSML-Rig-Simulator.exe"
  ${If} $R4 != ""
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "These are open and will be closed to install them:$\r$\n$R4$\r$\n$\r$\nA sync job or a simulator that is running stops with its program. Carry on?" IDOK +2
    Abort
  ${EndIf}
FunctionEnd

; Starts one installed program, from the folder its installer recorded.
!macro OpenIfDone TITLE EXE
  ${WordFind} "$Done" "|${TITLE}|" "E+1{" $R2
  ${IfNot} ${Errors}
    ReadRegStr $R3 HKCU "Software\${PUBLISHER}\${TITLE}" ""
    ${If} $R3 != ""
    ${AndIf} ${FileExists} "$R3\${EXE}"
      Exec '"$R3\${EXE}"'
    ${EndIf}
  ${EndIf}
!macroend

Function OpenInstalled
  !insertmacro OpenIfDone "${STORE_NAME}" "OpenWITSML-Practice-Store.exe"
  !insertmacro OpenIfDone "${SIM_NAME}" "OpenWITSML-Rig-Simulator.exe"
  !insertmacro OpenIfDone "${APP_NAME}" "OpenWITSML.exe"
FunctionEnd
