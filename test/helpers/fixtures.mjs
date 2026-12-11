export const TEST_TOKEN = 'TEST_ONLY_TOKEN_not_a_real_credential_0001'

export const states = [
  { entity_id: 'light.test_lamp', state: 'on', attributes: { friendly_name: 'Test lamp' } },
  { entity_id: 'light.test_strip', state: 'off', attributes: { friendly_name: 'Test strip' } },
  { entity_id: 'switch.test_plug', state: 'off', attributes: {} },
  { entity_id: 'lock.test_front_door', state: 'locked', attributes: {} },
  { entity_id: 'cover.test_curtain', state: 'open', attributes: {} },
  { entity_id: 'climate.test_thermostat', state: 'heat', attributes: {} },
  { entity_id: 'sensor.test_temp', state: '21', attributes: { unit_of_measurement: '°C' } },
  {
    entity_id: 'camera.test_cam',
    state: 'idle',
    attributes: {
      access_token: 'fixture_camera_secret',
      entity_picture: '/fixture/camera?token=fixture_picture_secret#image',
    },
  },
  {
    entity_id: 'person.test_user',
    state: 'home',
    attributes: { latitude: 1.25, longitude: -2.5, gps_accuracy: 10 },
  },
]

export const services = [{
  domain: 'light',
  services: { turn_on: { name: 'Turn on', target: { entity: [{ domain: 'light' }] } } },
}]

export function assertLoopbackUrl(value) {
  let url
  try {
    url = new URL(value)
  }
  catch {
    throw new Error('The HA test harness requires a loopback HTTP(S) URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password) {
    throw new Error('The HA test harness requires a loopback HTTP(S) URL')
  }
  return url
}
