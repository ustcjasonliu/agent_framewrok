/**
 * Generates `sample-customers.xlsx` — the customer book the bank_audit
 * business config audits. Run after editing:
 *
 *   node --import tsx examples/bank-audit/generate-sample-data.ts
 *
 * Columns:
 *   company                 企业名称
 *   established_year        成立年份
 *   registered_capital_wan  注册资本（万元）
 *   tax_rating              纳税信用评级（A/B/C/D）
 *   employee_count          社保参保人数
 *   legal_issues_count      涉诉记录数
 *   business_description    经营与场地描述（自由文本，供 LLM 规则判断）
 *
 * @module graph-agent/examples/bank-audit/generate-sample-data
 */

import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import ExcelJS from 'exceljs'

const COLUMNS = [
  'company',
  'established_year',
  'registered_capital_wan',
  'tax_rating',
  'employee_count',
  'legal_issues_count',
  'business_description',
] as const

interface CustomerRow {
  company: string
  established_year: number
  registered_capital_wan: number
  tax_rating: string
  employee_count: number
  legal_issues_count: number
  business_description: string
}

const ROWS: CustomerRow[] = [
  {
    company: '华睿精密制造有限公司',
    established_year: 2012,
    registered_capital_wan: 5000,
    tax_rating: 'A',
    employee_count: 320,
    legal_issues_count: 0,
    business_description:
      '公司自2012年起自有产权厂房与办公楼位于苏州工业园区，办公场地固定且稳定超过十年；主营精密零部件制造，近三年持续盈利，产能利用率稳定在八成以上；无行政处罚及涉诉记录；与多家上市公司保持长期稳定合作，商业口碑良好。',
  },
  {
    company: '恒信贸易有限公司',
    established_year: 2016,
    registered_capital_wan: 1500,
    tax_rating: 'B',
    employee_count: 45,
    legal_issues_count: 1,
    business_description:
      '租赁市中心写字楼办公，租约按期续签，办公场地固定；主营进出口贸易，业务持续经营，营收逐年小幅增长；2024年有一起买卖合同纠纷已结案；无空壳迹象，无行政处罚记录，同业口碑较好。',
  },
  {
    company: '蓝湾餐饮管理有限公司',
    established_year: 2023,
    registered_capital_wan: 800,
    tax_rating: 'C',
    employee_count: 12,
    legal_issues_count: 0,
    business_description:
      '公司2023年新设，目前以集中办公区工位作为注册地址，无独立固定办公场地，办公场地不固定；餐饮管理模式尚在探索，收入不稳定，团队规模较小；无行政处罚记录，市场口碑未知。',
  },
  {
    company: '云图生物科技有限公司',
    established_year: 2018,
    registered_capital_wan: 3000,
    tax_rating: 'A',
    employee_count: 88,
    legal_issues_count: 0,
    business_description:
      '生物科技研发企业，近两年办公场地先后搬迁三次，目前租赁联合办公工位，办公场地不固定；主营研发服务，业务持续经营，研发投入稳定；无空壳迹象；2025年受到过一次环保行政处罚，已整改；合作伙伴评价一般。',
  },
  {
    company: '晨安物流有限公司',
    established_year: 2015,
    registered_capital_wan: 1200,
    tax_rating: 'B',
    employee_count: 26,
    legal_issues_count: 2,
    business_description:
      '物流公司，自有仓储与固定办公场所，场地稳定；运输业务持续经营，运量逐年增长；无空壳迹象；无行政处罚记录，但有两起运输合同纠纷涉诉；客户口碑良好。',
  },
  {
    company: '卓远新能源科技有限公司',
    established_year: 2020,
    registered_capital_wan: 2000,
    tax_rating: 'A',
    employee_count: 60,
    legal_issues_count: 0,
    business_description:
      '新能源设备公司，注册地址为集中注册区，查无实际办公场地，多户企业共用同一地址，有空壳迹象；经营描述含糊，业务持续性存疑；无行政处罚记录；市场口碑未知。',
  },
]

async function main(): Promise<void> {
  const workbook = new ExcelJS.Workbook()
  workbook.creator = 'graph-agent examples'
  const sheet = workbook.addWorksheet('customers')
  sheet.addRow([...COLUMNS])
  sheet.getRow(1).font = { bold: true }
  for (const row of ROWS) {
    sheet.addRow(COLUMNS.map((key) => row[key]))
  }
  sheet.columns.forEach((column) => {
    column.width = 18
  })
  const file = resolve(fileURLToPath(import.meta.url), '..', 'sample-customers.xlsx')
  await workbook.xlsx.writeFile(file)
  console.log(`wrote ${file} (${ROWS.length} customers)`)
}

await main()