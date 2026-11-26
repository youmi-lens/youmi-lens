import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  process.env.SUPABASE_URL = 'https://stub.supabase.co'
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-service-key'
  return {
    client: null,
    existing: null,
    courseError: null,
    courseOwner: 'owner',
    courseDeleted: false,
    saved: null,
    courseFilters: [],
    recordingsSelects: [],
    upload: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', () => ({ createClient: () => state.client }))
vi.mock('./betaGate.mjs', () => ({
  verifyJwt: vi.fn(async (token) => (token === 'test-session' ? { userId: 'owner', email: 'test@example.com' } : null)),
  getEffectiveQuota: vi.fn(),
  checkUploadAllowed: vi.fn(),
  recordBetaUsage: vi.fn(),
  BETA_ERROR_CODES: { AUTH_REQUIRED: 'auth_required' },
}))

import { handleUploadAudio } from './uploadAudio.mjs'

const courseId = '00000000-0000-4000-8000-000000000001'
const otherCourseId = '00000000-0000-4000-8000-000000000003'
const recordingId = '00000000-0000-4000-8000-000000000002'

function req(course = courseId, overrides = {}) {
  return {
    headers: { authorization: 'Bearer test-session' },
    body: {
      recordingId,
      course: 'CS111',
      course_id: course,
      title: 'Lecture',
      mime: 'audio/webm',
      ...overrides,
    },
    file: { buffer: Buffer.from('audio'), size: 5 },
  }
}

function res() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
  }
}

beforeEach(() => {
  state.existing = null
  state.courseError = null
  state.courseOwner = 'owner'
  state.courseDeleted = false
  state.saved = null
  state.courseFilters = []
  state.recordingsSelects = []
  state.upload.mockReset()
  state.upload.mockResolvedValue({ error: null })
  state.client = {
    storage: { from: () => ({ upload: state.upload }) },
    from: (table) => {
      const filters = {}
      const chain = {
        select: (cols) => {
          if (table === 'recordings') state.recordingsSelects.push(cols)
          return chain
        },
        eq: (key, value) => {
          filters[key] = value
          if (table === 'courses') state.courseFilters.push([key, value])
          return chain
        },
        is: (key, value) => {
          filters[key] = value
          if (table === 'courses') state.courseFilters.push([key, value])
          return chain
        },
        maybeSingle: async () => (table === 'courses'
          ? {
              data: (
                (filters.id === courseId || filters.id === otherCourseId)
                && filters.user_id === state.courseOwner
                && filters.deleted_at === null
                && !state.courseDeleted
              )
                ? { id: filters.id }
                : null,
              error: state.courseError,
            }
          : { data: state.existing, error: null }),
        upsert: (payload) => {
          state.saved = { ...state.existing, ...payload }
          return chain
        },
        single: async () => ({ data: state.saved, error: null }),
      }
      return chain
    },
  }
})

describe('authenticated upload course ownership and backward compatibility', () => {
  it('persists an owned active UUID in the saved recording response (Desktop format)', async () => {
    const response = res()
    await handleUploadAudio(req(), response)
    expect(response.statusCode).toBe(200)
    expect(response.body.recording.course_id).toBe(courseId)
    expect(state.saved.user_id).toBe('owner')
    expect(state.courseFilters).toEqual([['id', courseId], ['user_id', 'owner'], ['deleted_at', null]])
    expect(state.upload).toHaveBeenCalledTimes(1)
  })

  it('rejects another user\'s course UUID before Storage or database writes (no orphaned upload)', async () => {
    state.courseOwner = 'someone-else'
    const response = res()
    await handleUploadAudio(req(), response)
    expect(response.statusCode).toBe(404)
    expect(response.body.error).toBe('course_unavailable')
    expect(state.upload).not.toHaveBeenCalled()
    expect(state.saved).toBeNull()
  })

  it('a missing course UUID produces the exact same 404 response as a foreign UUID (no existence oracle)', async () => {
    state.courseOwner = 'someone-else'
    const foreignRes = res()
    await handleUploadAudio(req(), foreignRes)

    state.courseOwner = 'owner'
    const missingRes = res()
    await handleUploadAudio(req('00000000-0000-4000-8000-000000000099'), missingRes)

    expect(missingRes.statusCode).toBe(404)
    expect(missingRes.body).toEqual(foreignRes.body)
    expect(state.upload).not.toHaveBeenCalled()
  })

  it('rejects a soft-deleted course before Storage upload', async () => {
    state.courseDeleted = true
    const response = res()
    await handleUploadAudio(req(), response)
    expect(response.statusCode).toBe(404)
    expect(response.body.error).toBe('course_unavailable')
    expect(state.upload).not.toHaveBeenCalled()
    expect(state.saved).toBeNull()
  })

  it('fails closed on a course lookup database error before Storage upload', async () => {
    state.courseError = { code: '42501', message: 'permission denied' }
    const response = res()
    await handleUploadAudio(req(), response)
    expect(response.statusCode).toBe(503)
    expect(response.body.error).toBe('course_lookup_failed')
    expect(state.upload).not.toHaveBeenCalled()
    expect(state.saved).toBeNull()
  })

  it.each(['not-a-uuid', '   ', ['duplicate-field'], {}, 12345])(
    'rejects malformed course_id input %j before any Storage or DB call',
    async (invalid) => {
      const response = res()
      await handleUploadAudio(req(invalid), response)
      expect(response.statusCode).toBe(400)
      expect(response.body.error).toBe('invalid_course')
      expect(state.upload).not.toHaveBeenCalled()
      expect(state.courseFilters).toEqual([])
      expect(state.saved).toBeNull()
    },
  )

  it('preserves iPad/legacy upload format when course_id is omitted (never queries courses or invents a UUID)', async () => {
    const request = req(undefined, { mime: 'audio/mp4', course: 'Biology 101' })
    delete request.body.course_id
    const response = res()
    await handleUploadAudio(request, response)
    expect(response.statusCode).toBe(200)
    expect(state.saved).not.toHaveProperty('course_id')
    expect(state.courseFilters).toEqual([])
    expect(state.recordingsSelects[0]).toBe('id,user_id,storage_path')
    expect(state.upload).toHaveBeenCalledTimes(1)
  })

  it('treats empty-string course_id as omitted for legacy form compatibility', async () => {
    const response = res()
    await handleUploadAudio(req(''), response)
    expect(response.statusCode).toBe(200)
    expect(state.saved).not.toHaveProperty('course_id')
    expect(state.courseFilters).toEqual([])
  })

  it('preserves upload idempotency when retrying the same recording with the same course_id', async () => {
    state.existing = { id: recordingId, user_id: 'owner', storage_path: `owner/${recordingId}.webm`, course_id: courseId }
    const response = res()
    await handleUploadAudio(req(courseId), response)
    expect(response.statusCode).toBe(200)
    expect(response.body.recording.course_id).toBe(courseId)
    expect(state.upload).toHaveBeenCalledTimes(1)
  })

  it('a legacy/iPad retry omitting course_id does not clear an existing stored course_id', async () => {
    state.existing = { id: recordingId, user_id: 'owner', course_id: courseId }
    const request = req()
    delete request.body.course_id
    const response = res()
    await handleUploadAudio(request, response)
    expect(response.statusCode).toBe(200)
    expect(response.body.recording.course_id).toBe(courseId)
    expect(state.upload).toHaveBeenCalledTimes(1)
  })

  it('blocks a retry that attempts to reassign an existing recording to a different course_id before Storage upload', async () => {
    state.existing = { id: recordingId, user_id: 'owner', storage_path: `owner/${recordingId}.webm`, course_id: courseId }
    const response = res()
    await handleUploadAudio(req(otherCourseId), response)
    expect(response.statusCode).toBe(409)
    expect(response.body.error).toBe('course_conflict')
    expect(state.upload).not.toHaveBeenCalled()
    expect(state.saved).toBeNull()
  })

  it('allows associating an owned course_id when retrying a previously unfiled (course_id=null) recording', async () => {
    state.existing = { id: recordingId, user_id: 'owner', storage_path: `owner/${recordingId}.webm`, course_id: null }
    const response = res()
    await handleUploadAudio(req(courseId), response)
    expect(response.statusCode).toBe(200)
    expect(response.body.recording.course_id).toBe(courseId)
    expect(state.upload).toHaveBeenCalledTimes(1)
  })

  it('preserves the recording ownership conflict guard before Storage upload', async () => {
    state.existing = { id: recordingId, user_id: 'someone-else' }
    const response = res()
    await handleUploadAudio(req(), response)
    expect(response.statusCode).toBe(409)
    expect(response.body.error).toBe('recording_conflict')
    expect(state.upload).not.toHaveBeenCalled()
    expect(state.saved).toBeNull()
  })
})
