// Content scenarios and appearance are independent: any scenario can use any theme.
export const scenarios = {
  other: { label:'通用收件', icon:'folder', title:'文件就位，安心交付', description:'请上传照片、视频、文档或整个文件夹，原始文件与目录结构会完整保留。', eyebrow:'YOUR PRIVATE FILE INBOX', tag:'每一份文件，都有归处', folderHint:'可按项目、日期或文件类型分文件夹上传。', pathHint:'日常收件/本次交付', sample:'我的私人收件箱' },
  photography: { label:'照片与视频', icon:'image', title:'每一份影像，完整抵达', description:'请将照片、原片和视频按文件夹整理后上传，保留原始画质。', eyebrow:'ORIGINALS, BEAUTIFULLY DELIVERED', tag:'原始画质，完整保留', folderHint:'可按「原片 / 精修 / 视频」分文件夹上传。', pathHint:'影像交付/本次拍摄', sample:'照片与视频交付' },
  baby: { label:'成长记录', icon:'heart', title:'留住成长里的小小瞬间', description:'照片、视频与成长记录，都可以在这里原样保存。', eyebrow:'LITTLE MOMENTS, BIG MEMORIES', tag:'记录每一次成长', folderHint:'可按月份、生日或成长阶段分文件夹上传。', pathHint:'成长记录/本月照片', sample:'宝宝的成长相册' },
  travel: { label:'旅行与活动', icon:'image', title:'把一路的精彩，收在一起', description:'将旅行、聚会或活动中的照片和视频，完整交付到这里。', eyebrow:'STORIES FROM EVERY JOURNEY', tag:'同行的故事，一起收藏', folderHint:'可按旅程、日期或活动分文件夹上传。', pathHint:'旅行活动/本次旅程', sample:'我们的旅行记录' },
  project: { label:'工作资料', icon:'file', title:'项目资料，在这里交付', description:'请按项目整理文档、设计稿、视频和压缩包，保留原始文件名。', eyebrow:'A SPACE FOR EVERY PROJECT', tag:'资料归档，有条不紊', folderHint:'可按「文档 / 设计稿 / 素材」分文件夹上传。', pathHint:'项目资料/本次交付', sample:'项目文件交付' },
  wedding: { label:'婚礼影像', icon:'heart', title:'婚礼的每一帧，都值得珍藏', description:'请上传婚礼的原片、精修照片与视频，可按文件夹整理。', eyebrow:'THE BEGINNING OF FOREVER', tag:'为爱，珍藏每一帧', folderHint:'可按「原片 / 精修 / 视频」分文件夹上传。', pathHint:'婚礼照片/本次婚礼', sample:'婚礼影像收件箱' },
};

export const themes = {
  minimal: { label:'简约灰蓝', description:'清爽、中性，适合各种文件交付', swatch:'#557191' },
  nature: { label:'自然青绿', description:'安静柔和，适合影像与旅行记录', swatch:'#496d58' },
  warm: { label:'暖杏时光', description:'温暖亲切，适合家人与成长记录', swatch:'#aa7862' },
  wedding: { label:'婚礼花园', description:'花园影像装饰，可选的婚礼风格', swatch:'#7b8768' },
};

export function scenarioFor(category) { return Object.hasOwn(scenarios, category) ? scenarios[category] : scenarios.other; }
export function themeFor(theme) { return Object.hasOwn(themes, theme) ? theme : 'minimal'; }
