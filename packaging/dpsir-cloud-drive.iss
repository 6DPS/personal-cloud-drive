; ==============================================================================
; DPSir Personal Cloud Drive - Inno Setup Script
; Commercial Windows Installer Builder (100% 简体中文 + 双目录自定义向导)
; ==============================================================================

#define MyAppName "DPSir 智云盘"
#define MyAppVersion "1.4.11"
#define MyAppPublisher "DPSir Studio"
#define MyAppExeName "DPSir-ZhiYunPan.exe"
#define MyIconFile "app-icon.ico"

[Setup]
AppId={{C81B8563-718D-4D3F-B5E3-A7851A31024D}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} v{#MyAppVersion}
AppPublisher={#MyAppPublisher}
ArchitecturesInstallIn64BitMode=x64compatible
ArchitecturesAllowed=x64compatible
DefaultDirName={autopf}\DPSir 智云盘
DefaultGroupName={#MyAppName}
AllowNoIcons=yes
DisableDirPage=no
OutputDir=..\dist
OutputBaseFilename=DPSir-ZhiYunPan-Setup-v{#MyAppVersion}
SetupIconFile={#MyIconFile}
WizardSmallImageFile=wizard-small.bmp
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\DPSir-ZhiYunPan.exe
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "chinesesimp"; MessagesFile: "ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "autostart"; Description: "开机自动在后台静默运行网盘服务 (端口8081常驻待命，手机可随时连，无弹窗打扰)"; GroupDescription: "自动化选项："; Flags: unchecked

[InstallDelete]
; 清理可能残留的旧版本启动项，确保干净安装
Type: files; Name: "{userstartup}\{#MyAppName}.lnk"
Type: files; Name: "{userstartup}\{#MyAppName}后台服务.lnk"
Type: files; Name: "{autostartup}\{#MyAppName}.lnk"
Type: files; Name: "{autostartup}\{#MyAppName}后台服务.lnk"

[Dirs]
; 放行普通用户对安装目录与核心代码目录的写入权限，确保即使默认装在 C:\Program Files 也能普通权限一键 OTA 热更新
Name: "{app}"; Permissions: users-modify
Name: "{app}\public"; Permissions: users-modify
Name: "{app}\scripts"; Permissions: users-modify
Name: "{app}\logs"; Permissions: users-modify

[Files]
; 原生桌面客户端引擎及运行库 (独立原生 EXE，彻底消除 Edge 图标问题)
Source: "native-bin\DPSir-ZhiYunPan.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "native-bin\Microsoft.Web.WebView2.Core.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "native-bin\Microsoft.Web.WebView2.WinForms.dll"; DestDir: "{app}"; Flags: ignoreversion
Source: "native-bin\WebView2Loader.dll"; DestDir: "{app}"; Flags: ignoreversion

; 运行时与核心程序
Source: "app-icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\runtime\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "..\server.js"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\package-lock.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\.env.example"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\public\favicon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "launch-desktop.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "stop-desktop.vbs"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\scripts\enable-autostart.vbs"; DestDir: "{app}"; DestName: "开启开机后台自启.vbs"; Flags: ignoreversion
Source: "..\scripts\disable-autostart.vbs"; DestDir: "{app}"; DestName: "关闭开机自启.vbs"; Flags: ignoreversion

; 依赖与静态资源库
Source: "..\node_modules\*"; DestDir: "{app}\node_modules"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\public\*"; DestDir: "{app}\public"; Excludes: "preview-dark-mode.html"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\scripts\*"; DestDir: "{app}\scripts"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\tools\*"; DestDir: "{app}\tools"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"
Name: "{group}\开机自启管理\开启开机后台自启"; Filename: "wscript.exe"; Parameters: """{app}\scripts\enable-autostart.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app-icon.ico"
Name: "{group}\开机自启管理\关闭开机后台自启"; Filename: "wscript.exe"; Parameters: """{app}\scripts\disable-autostart.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app-icon.ico"
Name: "{group}\停止网盘服务"; Filename: "wscript.exe"; Parameters: """{app}\stop-desktop.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app-icon.ico"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{autostartup}\{#MyAppName}后台服务"; Filename: "wscript.exe"; Parameters: """{app}\scripts\autostart-service.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\app-icon.ico"; Tasks: autostart

[Run]
; 自动配置 Windows 防火墙允许 8081 局域网访问（手机扫码互联畅通）
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""DPSir ZhiYunPan"" dir=in action=allow protocol=TCP localport=8081"; Flags: runhidden
; 安装完成后启动程序
Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Description: "立即启动 {#MyAppName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; 卸载时停止服务并清理防火墙规则
Filename: "wscript.exe"; Parameters: """{app}\stop-desktop.vbs"" /silent"; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopDPSirCloudDrive"
Filename: "wscript.exe"; Parameters: """{app}\scripts\disable-autostart.vbs"" /silent"; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "DisableDPSirCloudDriveAutostart"
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""DPSir ZhiYunPan"""; Flags: runhidden; RunOnceId: "RemoveDPSirFirewallRule"

[Code]
var
  DataDirPage: TInputDirWizardPage;
  DataDirInitializedFromEnv: Boolean;

function GetDefaultDataDir(): String;
begin
  if DirExists('D:\') then
    Result := 'D:\PersonalCloudDrive'
  else if DirExists('E:\') then
    Result := 'E:\PersonalCloudDrive'
  else
    Result := 'C:\PersonalCloudDrive';
end;

function ReadEnvStorageRoot(const EnvPath: String): String;
var
  RawAnsi: AnsiString;
  Text, Line, KeyPrefix: String;
  P: Integer;
begin
  Result := '';
  if not FileExists(EnvPath) then
    Exit;
  if not LoadStringFromFile(EnvPath, RawAnsi) then
    Exit;
  Text := Utf8Decode(RawAnsi);
  if Text = '' then
    Text := String(RawAnsi);
  KeyPrefix := 'STORAGE_BASE_ROOT=';
  while Text <> '' do
  begin
    P := Pos(#10, Text);
    if P > 0 then
    begin
      Line := Trim(Copy(Text, 1, P - 1));
      Delete(Text, 1, P);
    end
    else
    begin
      Line := Trim(Text);
      Text := '';
    end;
    if Pos(KeyPrefix, Line) = 1 then
    begin
      Result := Trim(Copy(Line, Length(KeyPrefix) + 1, MaxInt));
      Exit;
    end;
  end;
end;

function NormalizeDirForCompare(const DirPath: String): String;
begin
  Result := LowerCase(RemoveBackslashUnlessRoot(Trim(DirPath)));
end;

procedure InitializeWizard();
begin
  DataDirInitializedFromEnv := False;
  DataDirPage := CreateInputDirPage(
    wpSelectDir,
    '选择网盘数据存储位置',
    '您想将网盘上传的文件、账号与回收站数据保存在哪里？',
    '程序本体与网盘数据独立分开存放，后续升级或重装软件绝不影响您的个人文件。' + #13#10 +
    '建议选择空间充足的非系统盘，您可以点击“浏览...”选择位置，也可以直接在下方输入框自定义文件夹名称：',
    False,
    'PersonalCloudDrive'
  );
  DataDirPage.Add('');
  DataDirPage.Values[0] := GetDefaultDataDir();
end;

procedure CurPageChanged(CurPageID: Integer);
var
  ExistingEnvPath, ExistingStorage: String;
begin
  if (CurPageID = DataDirPage.ID) and (not DataDirInitializedFromEnv) then
  begin
    ExistingEnvPath := AddBackslash(WizardDirValue) + '.env';
    ExistingStorage := ReadEnvStorageRoot(ExistingEnvPath);
    if ExistingStorage <> '' then
      DataDirPage.Values[0] := ExistingStorage;
    DataDirInitializedFromEnv := True;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  ChosenDataDir, DriveRoot, NormData, NormApp: String;
begin
  Result := True;
  if CurPageID = DataDirPage.ID then
  begin
    ChosenDataDir := Trim(DataDirPage.Values[0]);
    if (Length(ChosenDataDir) < 3) or (ChosenDataDir[2] <> ':') or (ChosenDataDir[3] <> '\') then
    begin
      MsgBox('请输入包含盘符的完整网盘数据存储路径（例如：D:\PersonalCloudDrive）。', mbError, MB_OK);
      Result := False;
      Exit;
    end;

    DriveRoot := Copy(ChosenDataDir, 1, 3);
    if not DirExists(DriveRoot) then
    begin
      MsgBox('所选盘符 ' + DriveRoot + ' 不存在或无法访问，请重新选择有效的磁盘目录。', mbError, MB_OK);
      Result := False;
      Exit;
    end;

    NormData := NormalizeDirForCompare(ChosenDataDir);
    NormApp := NormalizeDirForCompare(WizardDirValue);
    if (NormData = NormApp) or (Pos(NormApp + '\', NormData) = 1) then
    begin
      MsgBox('为避免后续卸载软件时误删您的个人文件，网盘数据目录不能与程序安装目录相同或位于其内部。' + #13#10 + #13#10 +
             '请为网盘数据选择独立目录（例如：D:\PersonalCloudDrive）。', mbError, MB_OK);
      Result := False;
      Exit;
    end;

    DataDirPage.Values[0] := RemoveBackslashUnlessRoot(ChosenDataDir);
  end;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
var
  S: String;
begin
  S := '';
  if MemoDirInfo <> '' then
    S := S + MemoDirInfo + NewLine + NewLine;
  S := S + '网盘数据存储位置：' + NewLine + Space + DataDirPage.Values[0] + NewLine + NewLine;
  if MemoTasksInfo <> '' then
    S := S + MemoTasksInfo + NewLine;
  Result := S;
end;

// 准备安装前自动静默停止旧进程，避免文件占用
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Exec('taskkill.exe', '/F /IM DPSir-ZhiYunPan.exe /T', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec('powershell.exe', '-NoProfile -NonInteractive -Command "$p = Get-NetTCPConnection -LocalPort 8081 -ErrorAction SilentlyContinue; if ($p) { Stop-Process -Id $p.OwningProcess -Force -ErrorAction SilentlyContinue }"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := '';
end;

// 根据用户在向导中选择的网盘数据目录初始化或同步更新 .env（绝不破坏老用户的密码、API Key 等其余配置）
procedure CurStepChanged(CurStep: TSetupStep);
var
  EnvPath, ChosenStorage, Text, OutText, Line: String;
  RawAnsi: AnsiString;
  P: Integer;
  FoundStorageKey: Boolean;
begin
  if CurStep = ssPostInstall then
  begin
    ChosenStorage := Trim(DataDirPage.Values[0]);
    if ChosenStorage = '' then
      ChosenStorage := GetDefaultDataDir();
    ChosenStorage := RemoveBackslashUnlessRoot(ChosenStorage);

    // 自动创建用户指定的网盘数据目录（支持多级新目录）
    if not DirExists(ChosenStorage) then
      ForceDirectories(ChosenStorage);

    EnvPath := ExpandConstant('{app}\.env');
    if not FileExists(EnvPath) then
    begin
      OutText := 'PORT=8081' + #13#10 +
                 'HOST=0.0.0.0' + #13#10 +
                 'STORAGE_BASE_ROOT=' + ChosenStorage + #13#10 +
                 'CLOUD_DRIVE_PASSWORD=' + #13#10;
      SaveStringToFile(EnvPath, Utf8Encode(OutText), False);
    end
    else if LoadStringFromFile(EnvPath, RawAnsi) then
    begin
      Text := Utf8Decode(RawAnsi);
      if Text = '' then
        Text := String(RawAnsi);
      OutText := '';
      FoundStorageKey := False;
      while Text <> '' do
      begin
        P := Pos(#10, Text);
        if P > 0 then
        begin
          Line := Copy(Text, 1, P - 1);
          Delete(Text, 1, P);
        end
        else
        begin
          Line := Text;
          Text := '';
        end;
        if (Length(Line) > 0) and (Line[Length(Line)] = #13) then
          Delete(Line, Length(Line), 1);
        if Pos('STORAGE_BASE_ROOT=', Trim(Line)) = 1 then
        begin
          Line := 'STORAGE_BASE_ROOT=' + ChosenStorage;
          FoundStorageKey := True;
        end;
        OutText := OutText + Line + #13#10;
      end;
      if not FoundStorageKey then
        OutText := OutText + 'STORAGE_BASE_ROOT=' + ChosenStorage + #13#10;
      SaveStringToFile(EnvPath, Utf8Encode(OutText), False);
    end;
  end;
end;
