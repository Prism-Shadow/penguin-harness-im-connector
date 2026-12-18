// Validate the selected provider without importing a project, model runner or build lock.
export function modelConfig(project) {
  const choice = project?.default_model
  const source = project?.providers?.[choice?.provider]
  if (
    source?.client_type !== 'mmsp' ||
    typeof source.base_url !== 'string' ||
    typeof source.api_key !== 'string' ||
    !/^[!-~]{1,4096}$/.test(source.api_key) ||
    typeof choice?.model_id !== 'string' ||
    !/^[-a-z0-9_./:]{1,128}$/i.test(choice.model_id)
  )
    throw Error('unsupported_profile')
  const base = source.base_url.replace(/\/+$/, '')
  const url = URL.parse(base)
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    base !== (url.origin + url.pathname).replace(/\/+$/, '')
  )
    throw Error('invalid_provider')
  const stream = base.endsWith('/v1/stream')
    ? base
    : base.endsWith('/v1')
      ? base + '/stream'
      : base + '/v1/stream'
  return { model: choice.model_id, key: source.api_key, stream }
}
