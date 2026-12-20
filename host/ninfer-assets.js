// The converter writes native v4 files. Pin its source and tokenizer independently
// of the CUDA runtime, which follows the latest compatible Windows release.
export const commit = '06df21e774fdab3eb55b1dfa1b8988600a6a0582'
const qwen = '37561816e66b5b9153b1b64c10968c18c1e6f4a0'
export const converter = {
  name: 'converter.zip',
  url: 'https://codeload.github.com/iamwavecut/ninfer-all/zip/' + commit,
  size: 22924771,
  sha: '4e6283e892dbe27886273cf0e421d4e39f2375f6d044fadaff926ad296dcf925',
}
export const tokenizer = [
  ['chat_template.jinja', 9004, 'af16f654968d47d09a6c604e00370b12dbc21f76456f59c9e98b82e84d9f6375'],
  ['config.json', 4312, '191e0af232104ed8b65258cf3fb2b842e288008baca7633c11b82a1ac7203aab'],
  [
    'generation_config.json',
    202,
    'e70c136c1b78ddc1fb0905bac8e733a4dc448d4f852a5dd75143fffc70be550e',
  ],
  ['tokenizer.json', 12809320, '0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3'],
  [
    'tokenizer_config.json',
    9984,
    '207c03c41a06a9c3b0cc527d8a56115159c1eac6b59a4ffae85b646e773d074e',
  ],
].map(([name, size, sha]) => ({
  name,
  size,
  sha,
  url: 'https://huggingface.co/Qwen/Qwen3.8-27B/resolve/' + qwen + '/' + name,
}))
export const bundledRelease = {
  tag_name: '2026-12-20.1',
  assets: [
    {
      name: 'ninfer-windows-x64-cuda13.4-sm75-80-86-89-120a-06df21e774fd.7z.001',
      digest: 'sha256:6d7e88d6416952a6bf35975e181b9ffd9b22424203cd470051b820f0662e4790',
      size: 805932179,
      browser_download_url:
        'https://github.com/iamwavecut/ninfer-all/releases/download/2026-12-20.1/ninfer-windows-x64-cuda13.4-sm75-80-86-89-120a-06df21e774fd.7z.001',
    },
  ],
}
export function chooseArchive(r, gpu, asset) {
  if (!/^\d{4}-\d\d-\d\d(?:\.\d+)?$/.test(r.tag_name) || r.draft || r.prerelease)
    throw Error('NInfer 版本不匹配')
  const match = /^ninfer-windows-x64-cuda13\.\d+-sm[0-9a-]+-[0-9a-f]{12}\.7z\.001$/
  const file = asset('iamwavecut/ninfer-all', r, match)
  if (r.assets.some((a) => a.name === file.name.slice(0, -1) + '2'))
    throw Error('暂不支持多卷引擎安装包')
  const sms = file.name
    .split('-sm')[1]
    .split('-')
    .slice(0, -1)
    .map((x) => parseInt(x))
  if (!sms.some((sm) => Math.floor(sm / 10) === Math.floor(gpu.sm / 10) && sm <= gpu.sm))
    throw Error('没有匹配显卡的 NInfer CUDA 13 引擎')
  return file
}
