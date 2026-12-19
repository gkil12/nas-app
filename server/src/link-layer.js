/**
 * 服务端链接层（Link Layer）统一出口。
 *
 * 汇出三种可组合的接入能力：access 的接入目录与 /ping 能力声明、
 * 内建 relay 中转，以及 P2P 信令（UDP rendezvous）与 HTTP 适配。
 * 调用方（index.js / routes/system.js）可以直接从这里 import，避免散落三个文件。
 */
export * from './access.js';
export * from './relay.js';
export * from './p2p.js';
