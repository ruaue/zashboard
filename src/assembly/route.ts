import { ref } from 'vue'

// 独立于 router/index.ts 的轻量路由名状态，避免 assembly 层反向导入 router 造成循环依赖 TDZ。
export const currentRouteName = ref<string | symbol | undefined>(undefined)
