// honk 组 / 节点 UUID → 展示名称映射,由 proxies/honk 维护、connections/honk 读取。
export const honkNameById = new Map<string, string>()

export const resolveHonkName = (idOrName: string): string => honkNameById.get(idOrName) ?? idOrName
