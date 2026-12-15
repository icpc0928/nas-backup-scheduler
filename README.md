# NAS 備份排程

在 Windows 上把指定的資料夾定期備份到 NAS 的小工具。用畫面勾選要備份的資料夾、設定排程，實際的複製由 Windows 內建的 `robocopy` 和工作排程器完成，平常不會常駐佔用資源。

介面有兩種裝法：安裝在 Claude 桌面版裡的 App（Artifact 的「Install as app」功能），或不需要 Claude 的 Windows 安裝檔。兩者是同一個頁面 `nas-backup.html`，備份引擎都是同一支 PowerShell 腳本，設定檔也共用。

## 功能

- **樹狀勾選來源**：可以跨磁碟勾選多個資料夾。勾上層代表整個資料夾，也可以只勾裡面的幾個子資料夾。
- **多個任務、各自排程**：每個任務是一組「來源資料夾 + 目的地 + 排程」。
- **排程頻率**：每週、每兩週、每月、每次備份完成後隔 N 天、自訂星期幾。
- **保留原本的目錄結構**：備份到 `目的地\磁碟代號\原本的路徑`，例如 `D:\Photos\2024` 會放到 `\\nas\Backup\D\Photos\2024`。
- **只新增與更新，不刪除**：來源刪掉的檔案，NAS 上的那份會保留。
- **連線診斷**：目的地連不到時，會分辨是還沒存帳密、共用資料夾名稱不存在，還是子資料夾尚未建立。
- **Telegram 通知**：備份出問題時通知，也可以設定成功時也通知。
- **Claude 診斷面板**：備份出問題時，App 內的 Claude 會讀取執行結果和 log，說明原因和處理方式，也可以直接追問。它只能讀取，不會修改設定或檔案。
- **中斷後自動接續**：備份跑到一半遇到關機、重開機或斷電，下次開機登入後會自動接著跑。同一個任務不會同時執行兩份。
- **背景執行**：備份由排程器在背景執行，App 關著也會跑，不會跳出視窗。

## 需求

- Windows 10 或 11
- 一台開啟 SMB 檔案分享的 NAS，以及一個有讀寫權限的帳號
- 用 Claude App 版時：Claude 桌面版，且帳號可使用「Install as app」（目前為 beta 功能）
- 用安裝檔版時：不需要其他軟體。想用 Claude 診斷才需要裝好並登入 [Claude Code](https://claude.com/claude-code)

## 安裝

### Windows 安裝檔（不需要 Claude）

1. 到 GitHub 的 Releases 下載 `NAS-Backup-Setup-<版本>.exe`，或照下方「自己打包安裝檔」產生。
2. 執行安裝檔。安裝檔沒有程式碼簽章，Windows 可能跳出「Windows 已保護您的電腦」，按「其他資訊」→「仍要執行」。
3. 從桌面或開始功能表開啟「NAS 備份排程」。

不需要系統管理員權限，裝在目前使用者底下。和 Claude App 版共用 `文件\NasBackup` 的設定，兩邊可以同時裝，看到的是同一組任務。

#### 自己打包安裝檔

需要 Node.js 20 以上。

```powershell
cd desktop
npm install
npm run dist
```

安裝檔會產生在 `desktop\dist\`。`npm start` 可以不打包直接開啟 App。打包時會把 repo 根目錄的 `nas-backup.html` 包進去，所以改頁面只要改那一個檔案。

### Claude App 版

這個 App 需要「完整電腦存取」權限才能讀取資料夾、執行備份和建立排程。Claude 只允許對**你自己帳號建立的 App** 開啟這個權限，所以安裝方式分兩種。

#### 在自己的另一台電腦上安裝

用同一個 Claude 帳號登入那台電腦的 Claude 桌面版，在側邊欄的 Artifacts 清單找到「NAS 備份排程」，開啟後從 Share 選單選「Install as app」。

設定檔存在各台電腦本機，所以每台電腦可以有自己的任務和不同的 NAS。

#### 其他人安裝

別人不能直接安裝你分享的連結（會拿不到完整電腦存取權限），需要用自己的 Claude 帳號發佈一份：

1. 下載這個 repo 裡的 `nas-backup.html`。
2. 在 Claude 桌面版的 Code 分頁開一個對話，把檔案交給 Claude，並輸入：

   > 把這個 nas-backup.html 原封不動發佈成 artifact，capabilities 設為 `{"desktop": {}, "sample": {}}`。

3. 發佈完成後開啟該 artifact，從 Share 選單選「Install as app」。
4. 從桌面或開始功能表開啟 App，在權限視窗按「允許」。

發佈前建議先看過 `nas-backup.html` 的內容，或請 Claude 說明它會做什麼。這個 App 取得權限後可以在電腦上執行程式和讀寫檔案。

## 使用

1. 按「新增備份任務」，取一個名稱。
2. 按「勾選資料夾…」，勾選要備份的資料夾。
3. 在「目的地」填入 NAS 路徑，格式是 `\\NAS位址\共用資料夾名稱\子資料夾`，然後按「測試連線」。
   - 路徑的第一層必須是 NAS 上的共用資料夾名稱。
   - 如果 Windows 還沒存這台 NAS 的帳密，App 會讓你輸入帳號並開啟視窗輸入密碼。密碼直接交給 Windows 憑證管理員，App 不會經手。
4. 設定排程頻率和開始時間。
5. 按「儲存並套用排程」。
6. 想馬上跑一次就按「立即執行」。

## Claude 診斷

左欄的「Claude 診斷」會在右側開啟對話面板。

- 某次備份有問題時，面板會自動分析一次，每一次失敗的執行只會自動分析一次。可以在面板裡取消勾選「有問題時自動分析」。
- 也可以在任務的「執行狀態」按「請 Claude 分析這次的問題」，或直接輸入問題。
- Claude 能用的只有三個唯讀工具：列出任務與最近的執行結果、讀取某個任務的 log、測試某個任務的目的地連線。
- 每次提問會用到你自己的 Claude 用量，每次開啟 App 後第一次使用時 Claude 會先徵求同意。任務設定和 log 內容會傳給 Claude；Telegram Token 不會。

### 安裝檔版的 Claude 診斷

安裝檔版透過這台電腦上的 Claude Code 回答，用的是 Claude Code 本機的登入、訂閱方案和模型設定。

- 這台電腦沒裝 Claude Code 時，「Claude 診斷」按鈕不會出現，其他功能不受影響。
- 裝了但還沒登入時，面板會提示先在終端機執行 `claude` 完成登入。
- 每次提問時，App 會把設定和執行結果複製到一個暫存資料夾，Claude Code 只能讀那個資料夾裡的檔案，答完就刪除。複製時會拿掉 Telegram 設定，log 只取每個檔最後 1 MB。
- Claude Code 只開放讀檔工具（Read、Grep、Glob），不載入 MCP 伺服器，也不留對話紀錄。它不能執行指令，所以不能幫你測試連線，需要時會請你按「測試連線」。

### 在 Claude Code 裡診斷

`skills/nas-backup-doctor` 是同一套診斷知識的 Claude Code skill。把這個資料夾複製到 `%USERPROFILE%\.claude\skills\`，之後在 Claude Code 問「為什麼 NAS 備份失敗」之類的問題時就會套用。

## 備份的行為

每個來源資料夾會執行一次：

```
robocopy <來源> <目的地\磁碟代號\原路徑> /E /XO /FFT /Z /XJ /MT:<n> /R:1 /W:1
```

- 一律排除 `System Volume Information` 和 `$RECYCLE.BIN`，以及任務裡設定的排除資料夾名稱。
- 來源不存在或是空的時候會跳過該來源並回報問題，不會動到 NAS。
- 排程用目前登入的 Windows 帳號執行，到排程時間時電腦必須開著且已登入（鎖定畫面可以）。
- 同一個任務同時只會有一份在執行。執行中再按「立即執行」或剛好到排程時間，新的那一次會被略過。
- 備份被關機、重開機或斷電打斷時，下次登入約 1 分鐘後會自動接續（可在任務的排程設定關閉）。已複製完的檔案會跳過，所以是接著跑，不是從頭來。接續時如果 NAS 還連不上，會等最多 5 分鐘。這一次即使勾了「備份完成後自動關機」也不會關機。按「停止備份」停掉的不算中斷，不會接續。
- 「錯過排程時間後補跑」和「中斷後接續」是兩件事：前者是排程時間到了但電腦沒開，所以根本沒開始；後者是已經開始但沒跑完。
- 「每月」和「完成後隔 N 天」這兩種頻率，排程器會每天喚醒一次，由引擎判斷當天是不是備份日。在工作排程器裡看到它每天執行是正常的。

## 檔案位置

| 位置 | 內容 |
|---|---|
| `文件\NasBackup\config.json` | 任務與通知設定 |
| `文件\NasBackup\backup_engine.ps1` | 備份引擎，App 啟動時會自動寫入並保持最新 |
| `文件\NasBackup\logs\<任務id>.log` | robocopy 的完整 log |
| `文件\NasBackup\status\<任務id>.json` | 每個任務最近一次的執行結果 |
| 工作排程器 `\NasBackup\` | 每個任務一個排程，另有一個 `NasBackup-ResumeAtLogon` 負責登入後接續中斷的備份 |

Telegram 的 Bot Token 以明文存在 `config.json`。兩欄留空時會改用環境變數 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`。

## 注意事項

- **NAS 上不要有只差大小寫的同名資料夾**（例如 `MyPC` 和 `mypc`）。Windows 不分大小寫，備份可能寫進錯的那一個。
- **OneDrive 裡的資料夾**：只存在雲端的檔案被讀到時會整批下載回本機。
- **沒有版本保留**：檔案改過再備份，NAS 上的舊內容會被覆蓋。需要還原舊版本的話，請搭配 NAS 本身的快照功能。
- **App 每次更新後會重新詢問權限**，這是 Claude 的安全機制。

## 不透過 App 使用引擎

`engine/backup_engine.ps1` 是從 `nas-backup.html` 抽出來的同一份引擎，可以單獨使用。把它和 `config.json` 放在同一個資料夾（格式參考 `examples/config.example.json`），然後：

```powershell
# 依 config.json 建立或更新排程
powershell -NoProfile -ExecutionPolicy Bypass -File .\backup_engine.ps1 -Action Sync

# 立刻執行某個任務
powershell -NoProfile -ExecutionPolicy Bypass -File .\backup_engine.ps1 -Action Run -JobId photos -Force

# 查看狀態
powershell -NoProfile -ExecutionPolicy Bypass -File .\backup_engine.ps1 -Action Status
```

`nas-backup.html` 裡內嵌的引擎才是原始版本。修改引擎時請改 HTML 裡的那一份，再重新抽出。

## 移除

1. 在 App 裡刪除所有任務（會一併移除排程），或在工作排程器刪除 `\NasBackup\` 資料夾。
2. 刪除 `文件\NasBackup` 資料夾。
3. 在 Claude 桌面版移除已安裝的 App；安裝檔版從 Windows「設定 → 應用程式」解除安裝「NAS 備份排程」。

NAS 上已備份的檔案不會被動到。

## 授權

以 [MIT License](LICENSE) 釋出。
