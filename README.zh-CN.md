<!-- markdownlint-disable-file MD033 MD045 -->
<div align="center">

# 2FAHub

**自主可控双模 2FA 动态令牌保管库、零依赖极简内核与 Agent 机器调用中枢**

[![License](https://img.shields.io/badge/License-AGPL_v3-blue.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.5+-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Vue.js](https://img.shields.io/badge/Frontend-Vue_3.5-4FC08D.svg?style=flat-square&logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![TailwindCSS](https://img.shields.io/badge/CSS-Tailwind_v4-38B2AC.svg?style=flat-square&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED.svg?style=flat-square&logo=docker&logoColor=white)](https://github.com/dengyie/2fa-hub/pkgs/container/2fa-hub)
[![Tests](https://img.shields.io/badge/tests-48%20passed-brightgreen.svg?style=flat-square)]()

[English](./README.md) · [简体中文](./README.zh-CN.md) · [核心特性](#核心特性) · [系统架构](#系统架构全景) · [快速上手](#快速上手-docker) · [Agent 接口](#agent-机器调用接口) · [设计决策](#设计决策与安全考量)

<br>

<p align="center">
  <b>彻底摆脱商业云端强制绑定与单机设备凭证孤岛的两难困局。</b><br>
  将登录用户的 AES-256-GCM 云端加密多端同步，与免注册游客的纯本地离线隔离保险库完美融合于一体。<br>
  服务端零 npm 外部运行时依赖，原生集成 node:sqlite 与 WebCrypto，经过 RFC 4226/6238 官方测试集严格验证，专设细粒度权限的 Agent Machine API。
</p>

</div>

---

## 痛点与架构对比

绝大多数开源二次验证工具常陷入两难抉择：要么强制将敏感种子托管于第三方商业云，要么将数据锁死在单一移动设备中无法实现自动化调用：

| 评估维度 | 2FAHub 动态保管库 | 传统手机 Authenticator 应用 | 商业闭源托管 SaaS |
| :--- | :--- | :--- | :--- |
| **运行模式** | 双模支持：云端同步 + 100% 离线本地游客模式 | 单机本地存储，设备损坏即丢失 | 强制将数据托管于厂商中心化服务器 |
| **服务端运行时** | 零 npm 运行时依赖（`node:sqlite` + `node:crypto`） | 无服务端（纯手机端） | 闭源复杂微服务架构，黑盒不可见 |
| **自动化集成** | 专属 Agent 机器调用接口（HMAC 密钥，一键出码） | 仅限人工看屏手输，无法机器化集成 | 高昂商业 API 订阅费用 |
| **静态加密强度** | 强制落盘加密（AES-256-GCM + HKDF 子密钥派生） | 依赖手机系统本地 Keychain | 服务端持有解密根密钥 |
| **RFC 契约合规** | 完整通过 RFC 4226 与 RFC 6238 官方全量测试集 | 各客户端实现参差不齐 | 私有非标准逻辑 |
| **供应链安全** | 服务端零外部第三方模块，供应链风险归零 | 依赖移动应用生态打包体系 | 闭源第三方黑盒依赖 |

---

## 核心特性

| 模块 | 特性亮点 | 技术实现与优势 |
| :--- | :--- | :--- |
| **双模存储引擎** | 云端同步与本地模式合一 | 注册用户条目以 AES-256-GCM 加密落入 SQLite；游客模式条目保存在浏览器 `localStorage`，绝不触网。 |
| **RFC 官方向量校验** | 算法严谨度 100% 达标 | 支持 TOTP / HOTP，涵盖 SHA1/SHA256/SHA512、6–10 位长度与自定义步长，通过官方 RFC 标准测试集校验。 |
| **Agent 机器接口** | 专为自动化 Agent 设计 | 独立 Machine API 密钥与三档细粒度权限（`code` 出码、`read` 只读元数据、`manage` 增删改），API v1 严禁透传密文。 |
| **服务端零 npm 依赖** | 极简攻击面与无感升级 | 纯原生 Node.js ESM 内置模块构建（`node:sqlite`、`node:crypto`、`node:http`），彻底免除供应链投毒风险。 |
| **14 天回收站机制** | 意外防删与定时自愈 | 删除条目保留 14 天安全冷却期，支持一键还原；服务端定时自愈任务彻底擦除过期项，绝不留存暗桩。 |
| **通用生态无缝迁移** | 零厂商锁定，自由导入导出 | 支持 2FAS、Aegis（明文）、Google Authenticator `otpauth://` 链接与 2FAHub JSON，秒级迁入迁出。 |
| **租户管理中枢** | 完善的管理员控制面板 | 首位注册用户晋升超级管理员：管理用户启停、重置密码即时踢下线、审批邀请码与查看全量安全审计日志。 |
| **极速现代前端** | 移动端优先的响应式体验 | 基于 awesome-ui 标准组件库的 Vue 3 + Tailwind CSS v4，支持亮色/暗色/跟随系统主题切换与摄像头扫码。 |

---

## 系统架构全景

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        终端客户端与外部调用方                          │
│  ├─ 现代桌面与移动端浏览器 (Vue 3)  ├─ 本地摄像头扫码录入 (jsQR)       │
│  └─ 自主 AI 智能体 (Agent API)     └─ 外部 CI/CD 与自动化脚本调用     │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                      2FAHub 网关与安全防护层                           │
│  ├─ 纯 JSON API 路由器             ├─ 精确 CORS Origin 跨域白名单      │
│  ├─ Cookie / Bearer 鉴权中枢       ├─ IP 防爆破喷洒与暴力破解限流器    │
│  └─ Scoped API Key 校验引擎        └─ 安全响应头 / CSP / 框架阻断      │
└───────────────────┬────────────────────────────────┬───────────────────┘
                    │                                │
                    ▼                                ▼
┌───────────────────────────────────────┐ ┌──────────────────────────────┐
│        服务端引擎 (零 NPM 依赖)       │ │         前端独立保险库       │
│  ├─ node:crypto (AES-256-GCM / HKDF)  │ │  ├─ WebCrypto (PBKDF2 200k)  │
│  ├─ node:sqlite (WAL 模式高性能存储)  │ │  ├─ LocalStorage 硬件隔离    │
│  └─ 后台定时回收站清理与审计任务      │ │  └─ 客户端本地毫秒算码引擎   │
└───────────────────────────────────────┘ └──────────────────────────────┘
```

---

## 快速上手 (Docker)

### 1. Docker Compose 编排启动

```bash
# 克隆代码仓库
git clone https://github.com/dengyie/2fa-hub.git
cd 2fa-hub

# 启动容器服务
docker compose up -d

# 打开浏览器访问 http://127.0.0.1:8000
# 首位注册的用户将自动获得超级管理员权限
```

### 2. 单容器镜像运行

GitHub Container Registry (GHCR) 已持续自动构建多架构镜像（amd64 / arm64）：

```bash
docker run -d \
  --name 2fa-hub \
  -p 127.0.0.1:8000:8000 \
  -v 2fa-hub-data:/data \
  ghcr.io/dengyie/2fa-hub:latest
```

### 3. 反向代理配置（以 Caddy 为例）

```caddy
2fa.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8000
}
```

### 4. 环境变量参考

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8000` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；确需对外监听必须显式 `HOST=0.0.0.0` |
| `DATA_DIR` | `./data` | 数据目录（SQLite 库 + `.master_key`） |
| `MASTER_KEY` | 自动生成落盘 | 64 位 hex 根密钥；**丢失即无法解密已存 secret，必须备份** |
| `TOKEN_TTL_DAYS` | `14` | 会话有效期（天） |
| `REGISTER_MODE` | `open` | 注册模式：`open` / `closed`（仅管理员建号）/ `invite` |
| `INVITE_CODE` | 空 | `invite` 模式下的邀请码（未配置时视为关闭注册） |
| `CF_TURNSTILE_ENABLED` | 关 | 置 `1`/`true` 启用 Turnstile 人机验证 |
| `CF_TURNSTILE_SITEKEY` / `CF_TURNSTILE_SECRET_KEY` | 空 | Turnstile 凭据（亦可经管理后台设置） |
| `COOKIE_SECURE` | `1` | 置 `0` 关闭 Secure Cookie（仅本地 HTTP 调试用） |
| `COOKIE_SAMESITE` | `Strict` | 前后端分离跨站部署时改 `None`（需 Secure=1） |
| `ALLOWED_ORIGINS` | 空 | 分离部署时允许的前端来源（逗号分隔精确 origin） |
| `TRUST_PROXY` | `0` | 位于可信反代之后置 `1`（客户端 IP 取 XFF，否则限流可被伪造头绕过） |
| `STATIC_DIR` | `web/dist` | 前端静态资源目录 |
| `ONEMAIL_SEND_URL` | 空 | 忘记密码发信：One-Mail 外部发信 API 地址（三项齐备才启用） |
| `ONEMAIL_SEND_TOKEN` | 空 | 发信地址的 Address JWT（发信身份） |
| `ONEMAIL_FROM` | 空 | 发件地址（须与 JWT 地址一致）；缺失时 fail-closed 走管理员重置 |

---

## Agent 机器调用接口

自动化智能体（Agent）和运维脚本可借助专属的 Machine API Key 实时读取验证码，而无需人工登录。

### 权限等级模型

| 权限等级 (Scope) | 允许的操作范围 | 安全隔离准则 |
| :--- | :--- | :--- |
| **`code`** | 获取实时 TOTP 动态码 / 推进 HOTP 计数器 | 严格限定在用户指定的白名单条目内 |
| **`read`** | 查询条目元数据（标签、发行者、类型） | 绝不返回明文 Secret 种子 |
| **`manage`** | 完整条目创建、修改与移入回收站 | 完整的业务级生命周期权限 |

### 接口调用示例

```bash
# 获取指定 ID 条目的实时验证码
curl -s http://127.0.0.1:8000/api/v1/entries/4/code \
  -H "Authorization: Bearer 2fa_key_live_..." \
  -H "Accept: application/json"
```

#### 响应报文结构
```json
{
  "code": "849201",
  "remaining": 24,
  "period": 30
}
```

> **HOTP 消费机制提示**：HOTP 请求成功会即时推进一步计数器。若遇网络超时，切勿自动盲目重试，避免因响应包丢失而导致计数器错位。TOTP 为无状态时间戳计算，可安全随时重试。

---

## 备份与容灾恢复

系统核心持久化数据均保存在指定的 `DATA_DIR` 目录中（Docker 内置为 `/data`）：

| 资产文件 | 文件作用说明 | 关键程度 |
| :--- | :--- | :--- |
| **`2fa-hub.db`** | 核心数据库文件，包含用户账号与全量密文条目 | 核心资产 |
| **`.master_key`** | 首次启动生成的加密根密钥 | 绝不可丢失 |

> **关键提醒**：备份时必须将 `2fa-hub.db` 与 `.master_key` 同时打包。一旦丢失 `.master_key`，服务端所有保存的种子密钥均永久无法解密。

---

## 设计决策与安全考量

| 设计决策 | 架构理由与工程价值 |
| :--- | :--- |
| **计算下沉至客户端** | 服务端零出码负载；本地访客模式天然离线可用；单一纯粹的代码路径更便于安全审计。 |
| **零 npm 外部运行时依赖** | 作为安全核心组件，必须维持最小可能攻击面，从根源消除三方包投毒与供应链风险。 |
| **强制全程落盘加密** | 吸取同类开源工具（如 2FAuth）的教训——可选加密或静默明文降级极易导致误操作泄密。 |
| **前后端完全分离架构** | 前端 SPA 可部署至边缘静态托管（Cloudflare Pages、Vercel），后端 API 独立部署与加固。 |

---

## 本地开发指南

```bash
# 1. 启动后端 API（Node >= 22.5，无需安装任何 npm 包）
cd server
npm start            # 监听 http://127.0.0.1:8000

# 2. 启动前端热重载开发环境
cd ../web
npm install
npm run dev          # 自动将 /api 请求代理转发至 :8000

# 3. 运行全量后端单元测试与 RFC 官方向量验证
cd ../server
node --test test/*.js
```

---

## 模块结构

```text
2fa-hub/
├── shared/          # 跨端通用数学库（RFC 4226/6238 验证、Base32 编解码、URI 解析）
├── server/          # Node.js 原生 ESM 后端（零 npm 外部依赖）
│   ├── src/         # 核心模块：加密（AES-GCM / HKDF / scrypt）、数据库、HTTP 路由、限流
│   │   └── routes/  # 认证鉴权、条目管理、管理面板、API 密钥与 Agent API v1
│   └── test/        # 官方 RFC 向量与端到端接口测试套件
├── web/             # Vue 3 + Vite + Tailwind CSS v4 单页应用
│   └── src/
│       ├── views/       # 云端保险库、本地保险库、用户登录与管理控制台
│       ├── components/  # OtpCard 令牌卡片、EntryModal、摄像头扫码、导入导出
│       └── lib/         # WebCrypto 本地引擎、数据解析器、全局状态管理
├── docs/            # 详细 API 规范与接入指引
└── Dockerfile       # 多阶段单容器生产构建
```

---

## 参与贡献与许可证

欢迎提交 Issue 和 Pull Request！
在提交贡献前，请确保全量测试套件通过：

```bash
node --test server/test/*.js
```

本项目采用 [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE) 开源协议。
