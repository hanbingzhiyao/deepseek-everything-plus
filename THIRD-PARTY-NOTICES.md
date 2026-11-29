# 第三方组件声明 / Third-Party Notices

本插件（`dsh-everything-plus`）自身代码以 MIT 许可发布，见 `LICENSE`。
下列第三方组件随包分发或按需下载，版权归原作者，按各自许可使用。

## ES — Everything Command Line Interface

| 项 | 值 |
| --- | --- |
| 文件 | `bin/es.exe`（缺失时自动下载到 `%LOCALAPPDATA%\dsh-everything\es.exe`） |
| 版本 | 1.1.1.40（x86） |
| 版权 | Copyright (c) 2025 voidtools |
| 许可 | MIT（许可证全文见 `LICENSE-ES.txt`） |
| 来源 | https://www.voidtools.com/ES-1.1.1.40.x86.zip |
| SHA-256 | `871B0F2E9E612219B9CCEB3EAFA3D894A0E64E27998747DFD6F9589639DC66F5` |
| 大小 | 221352 字节 |

ES 是 Everything 的官方命令行客户端，未经修改原样分发。插件调用它通过 IPC 读取本机索引，
不修改 Everything 的安装、配置或索引。

## Everything（可选，本插件不分发）

| 项 | 值 |
| --- | --- |
| 用途 | 提供 NTFS 文件名索引（本插件的数据来源） |
| 版权 | Copyright (c) David Carpenter / voidtools |
| 许可 | MIT 措辞的自由软件许可（见安装目录 `License.txt`） |
| 来源 | https://www.voidtools.com/downloads/ |

Everything 需要用户自行安装并保持后台运行；本插件只读取它的索引，不打包它。
