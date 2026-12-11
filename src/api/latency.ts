const getLatencyFromUrlAPI = (url: string, timeoutMs = 4000) => {
  return new Promise<number>((resolve) => {
    let settled = false
    const startTime = performance.now()
    const img = document.createElement('img')
    const finish = (latency: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      img.onload = null
      img.onerror = null
      img.src = ''
      img.remove()
      resolve(latency)
    }
    const timer = setTimeout(() => finish(0), timeoutMs)
    img.src = url + '?_=' + new Date().getTime()
    img.style.display = 'none'
    img.onload = () => finish(performance.now() - startTime)
    img.onerror = () => finish(0)

    document.body.appendChild(img)
  })
}

export const getCloudflareLatencyAPI = () => {
  return getLatencyFromUrlAPI('https://www.cloudflare.com/favicon.ico')
}

export const getYouTubeLatencyAPI = () => {
  return getLatencyFromUrlAPI('https://yt3.ggpht.com/favicon.ico')
}

export const getGithubLatencyAPI = () => {
  return getLatencyFromUrlAPI('https://github.githubassets.com/favicon.ico')
}

export const getBaiduLatencyAPI = () => {
  return getLatencyFromUrlAPI('https://apps.bdimg.com/favicon.ico')
}
