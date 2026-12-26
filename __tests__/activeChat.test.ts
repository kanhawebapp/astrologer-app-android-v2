/**
 * @jest-environment-options {"customExportConditions":["node","node-addons"]}
 */
import {expect, jest, test} from '@jest/globals';
import {graphqlRequest} from '../src/services/graphqlClient';
import {getActiveChatByAstrologerId} from '../src/features/chat/data/chatRepository';
import reducer, {
  applyActiveChatDetails,
  decrementSessionTime,
  setActiveSession,
} from '../src/store/slices/chatSlice';

jest.mock('../src/services/graphqlClient', () => ({graphqlRequest: jest.fn()}));

const data = {
  astrologerId: 'a',
  roomId: 'r',
  sessionId: 's',
  userId: 'u',
  remainingSeconds: 42,
  isExpired: false,
};

async function read(payload: unknown, success = true) {
  jest.mocked(graphqlRequest).mockResolvedValueOnce({
    getActiveChatByAstrologerId: {success, data: payload},
  });
  return getActiveChatByAstrologerId('token', 'a');
}

test('rejects failed, empty, and invalid responses', async () => {
  expect(await read(data, false)).toBeNull();
  expect(await read(null)).toBeNull();
  expect(await read({})).toBeNull();
  expect(await read({...data, remainingSeconds: NaN})).toBeNull();
  expect(await read({...data, astrologerId: 'other'})).toBeNull();
});

test('keeps only available profile fields and uses the existing countdown', async () => {
  const session = await read({
    ...data,
    userName: ' Ada ',
    gender: ' ',
    occupation: ' Teacher ',
    dob: null,
    birthTime: '12:30',
    birthPlace: 'Pune',
  });
  expect(session?.customerProfile).toEqual({
    userName: 'Ada',
    occupation: 'Teacher',
    birthTime: '12:30',
    birthPlace: 'Pune',
  });
  expect(graphqlRequest).toHaveBeenLastCalledWith(
    expect.objectContaining({query: expect.stringMatching(/gender\s+occupation\s+dob/)}),
  );
  const state = reducer(undefined, setActiveSession(session));
  expect(
    reducer(state, decrementSessionTime()).activeSession?.remainingTime,
  ).toBe(41);
});

test('pending response preserves the name and only stops the matching session', async () => {
  const session = (await read({...data, userName: 'Ada', occupation: 'Teacher'}))!;
  const state = reducer(undefined, setActiveSession(session));
  const expired = (await read({
    ...data,
    userName: ' ',
    gender: 'F',
    occupation: '  ',
    isExpired: true,
  }))!;
  expect(
    reducer(state, applyActiveChatDetails({...expired, sessionId: 'other'})),
  ).toBe(state);
  const updated = reducer(state, applyActiveChatDetails(expired));
  expect(updated.activeSession?.customerProfile?.occupation).toBeUndefined();
  expect(updated.activeSession).toMatchObject({
    userName: 'Ada',
    customerProfile: {userName: 'Ada', gender: 'F'},
    remainingTime: 0,
  });
  expect(
    reducer(updated, decrementSessionTime()).activeSession?.remainingTime,
  ).toBe(0);
});
