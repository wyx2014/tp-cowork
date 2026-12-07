import type { Catalog } from './common.ts'

export interface ApiToolItem {
  id: string
  name: string
  displayName: string
  description: string
  status: 'ready' | 'conflict'
}

export interface ApiToolsApi {
  inventory(): Promise<Catalog<ApiToolItem>>
}

