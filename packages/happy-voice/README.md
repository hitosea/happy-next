# happy-voice

Happy Next 的**语音网关**：基于火山引擎 **豆包实时语音模型 3.0（Seeduplex 混合编排）** 与 **Seed-TTS 3.0 双向流式 WebSocket** 的 Fastify 服务。

为客户端（happy-app）提供两类能力：

1. **实时语音通话**——网关签发火山 RTC 进房 token 并调用 OpenAPI `StartVoiceChat` 拉起 Seeduplex 混合编排智能体（`S2SConfig: volcano_duplex, OutputMode=1` + `LLMConfig: ArkV3, ThinkingType=disabled`）。听与说由 Seeduplex 全双工完成，工具决策由外挂豆包 LLM 完成并通过 RTC 二进制消息投递到**客户端执行**（`ExternalTextToSpeech` 主动播报同样直接工作）。
2. **消息朗读 TTS**——`「朗读消息」`功能，通过 **Seed-TTS 3.0 双向流式 WebSocket** 与 Ark 文本清洗并发流水线输出 chunked MP3 与 HLS Event 分段（支持 iOS 断点续播），不再做旧版 REST 静默降级。

> 实时对话与消息朗读全站共用同一把新版豆包语音 **API Key**（`VOLC_SPEECH_API_KEY`）和同一套 **TTS 3.0 音色 ID**（默认 `multi_female_tuanzi_v3_uranus_bigtts`，团子 3.0）。

## 架构

```
happy-app ──HTTP──> happy-voice (本服务)
   │                   │  签发 RTC token
   │                   └─ OpenAPI StartVoiceChat ──> 火山 RTC (Seeduplex 3.0 + ArkV3 FC)
   └──────── RTC 音频 / 二进制 tool+func+ctrl ──────> 同一房间

「朗读消息」→ POST /v1/voice/tts/stream/prepare
               → Ark 清洗 ∥ Seed-TTS 3.0 WS (X-Api-Key)
               → GET /v1/voice/tts/stream/:id/{audio.mp3, playlist.m3u8, seg/*.mp3, status}
```

- 实时对话的音频与控制消息走 **RTC**（不经过本服务）。
- 本服务只做：进房鉴权（token）、起/停智能体、TTS 3.0 流式朗读、文本清洗。
- 会话状态存在内存 `sessionStore`，定时清理过期项。

## HTTP 接口

所有 `/v1/*` 控制接口需带 `Authorization: Bearer <short-lived voice token>`（由 happy-server 的 `/v1/voice/token` 签发）；流媒体播放 URL 含一次性 capability token，播放器可直接 GET。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET  | `/healthz` | 健康检查 |
| POST | `/v1/voice/session/start` | 启动实时语音会话（返回 RTC 凭证并调用 `StartVoiceChat`） |
| POST | `/v1/voice/session/stop` | 停止会话（`StopVoiceChat`） |
| GET  | `/v1/voice/session/:gatewaySessionId/status` | 查询会话状态 |
| POST | `/v1/voice/tts/stream/prepare` | 准备 TTS 3.0 流式朗读，返回 `audio.mp3` 与 `playlist.m3u8` URL |
| GET  | `/v1/voice/tts/stream/:streamId/audio.mp3` | 流式/可 Range 的 MP3 音频流 |
| GET  | `/v1/voice/tts/stream/:streamId/playlist.m3u8` | iOS AVPlayer 用 HLS Event 播放列表 |
| GET  | `/v1/voice/tts/stream/:streamId/seg/:index.mp3` | HLS Packed Audio MP3 分片 |
| GET  | `/v1/voice/tts/stream/:streamId/status` | 查询朗读流合成进度与可续播状态 |
| POST | `/v1/voice/clean` | 纯文本清洗（供通话中 `ExternalTextToSpeech` 播报前调用） |
| GET  | `/test` | 仅 dev：浏览器测试台，验证 RTC 音频闭环 |

## 环境变量

见 `.env.example`，分为**必填**（无默认值，缺失则启动报错）与**可调**（均有默认值）。

必填 6 项：
`VOICE_AUTH_SECRET`、`VOLC_RTC_APP_ID`、`VOLC_RTC_APP_KEY`、`VOLC_ACCESS_KEY_ID`、`VOLC_SECRET_ACCESS_KEY`、`VOLC_SPEECH_API_KEY`。

- 火山 RTC 应用**必须是「AI 智能体」类型**。
- `VOLC_ACCESS_KEY_ID/SECRET` 是 IAM 访问密钥，用于 OpenAPI 签名（`StartVoiceChat` / `StopVoiceChat`）。
- `VOLC_SPEECH_API_KEY` 是豆包语音新版控制台 API Key，TTS 3.0 WS 与 Seeduplex 实时对话共用。

完整变量与默认值以 `sources/runtime/env.ts` 为准。

## 运行

默认端口 **3040**（`PORT`）。

```bash
# 开发（读取 .env.local）
cp .env.example .env.local   # 填好必填项
yarn dev

# 生产
yarn start

# 类型检查与单测
yarn typecheck
npx vitest run
```

Docker（仓库根 `docker-compose.yml` 已包含本服务）：

```bash
docker compose up -d happy-voice
```

## 目录

```
sources/
  main.ts                 # Fastify 启动 + dev 测试台
  api/routes.ts           # HTTP 接口
  runtime/
    env.ts                # 环境变量 schema（唯一真源）
    rtcToken.ts           # 火山 RTC 进房 token 签发
    rtcOpenApi.ts         # StartVoiceChat / StopVoiceChat（Seeduplex 3.0 混合编排）
    ark.ts                # 豆包/Ark 调用（文本清洗）
    ttsV3.ts              # Seed-TTS 3.0 双向流式 WS 客户端
    ttsStreamSession.ts   # 流式朗读调度、HLS 分片与断点续播
    prompts.ts            # 系统 prompt 渲染
    sessionStore.ts       # 内存会话存储
  types/voice.ts          # 类型
prompts/                  # 系统 prompt 模板
```
