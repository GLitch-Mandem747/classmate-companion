!macro customInstall
  Delete "$INSTDIR\Classmate Companion.exe"
  CopyFiles /SILENT "$INSTDIR\resources\Classmate Companion Bootstrap.exe" "$INSTDIR\Classmate Companion.exe"
  IfErrors 0 +2
    Abort "The recovery launcher could not be installed."
  CreateShortCut "$DESKTOP\Classmate Companion.lnk" "$INSTDIR\Classmate Companion.exe" "" "$INSTDIR\Classmate Companion Runtime.exe" 0
  CreateShortCut "$SMPROGRAMS\Classmate Companion.lnk" "$INSTDIR\Classmate Companion.exe" "" "$INSTDIR\Classmate Companion Runtime.exe" 0
!macroend
