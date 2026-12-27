'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
// eslint-disable-next-line n/no-unsupported-features/node-builtins -- Available in Node.js 18.0.
const { test } = require('node:test');
const { promisify } = require('node:util');

const Spawnpoint = require('spawnpoint');

const plugin = require('..');
const codes = require('../codes/nats.json');
const defaults = require('../config/nats.json');

const initialize = promisify(plugin.exports.bind(plugin));

function createApp() {
	const app = new Spawnpoint();
	app.registerCodes(codes);
	app.config.nats = {
		...defaults,
		connection: {},
		lazy: true,
		subscribe_prefix: 'jobs.',
	};
	return app;
}

test('NATS plugin', async (testContext) => {
	await testContext.test('registers and shuts down without opening a lazy connection', async () => {
		const app = createApp();
		const registered = once(app, 'app.register');
		await initialize(app);
		assert.deepEqual(await registered, ['nats']);
		assert.equal(app.nats.connection, undefined);

		const deregistered = once(app, 'app.deregister');
		app.emit('app.close');
		assert.deepEqual(await deregistered, ['nats']);
	});

	await testContext.test('publishes JSON with the supplied subject and options', async () => {
		const app = createApp();
		await initialize(app);
		const sent = [];
		app.nats.connection = {
			publish: (...args) => sent.push(args),
		};

		await promisify(app.nats.publish)('lookup', { id: 42 }, { reply: 'inbox' });
		assert.deepEqual(sent, [['lookup', '{"id":42}', { reply: 'inbox' }]]);
	});

	await testContext.test('strips the subscription prefix and sends an ack, updates and only one response', async () => {
		const app = createApp();
		await initialize(app);
		const replies = [];
		const body = { id: 42 };
		app.nats.connection = {
			subscribe(subject, options) {
				assert.equal(subject, 'jobs.*');
				assert.equal(options.queue, 'workers');
				return [{ subject: 'jobs.lookup', reply: 'inbox', json: () => body }];
			},
			publish: (subject, data) => replies.push([subject, JSON.parse(data)]),
		};

		const message = await new Promise((resolve) => {
			app.nats.subscribe('*', { queue: 'workers' }, (data, handler, subject) => {
				resolve({ data, handler, subject });
			});
		});
		assert.deepEqual(message.data, body);
		assert.equal(message.subject, 'lookup');
		message.handler.update('pending');
		message.handler.response(null, 'done');
		message.handler.response(null, 'duplicate');
		assert.deepEqual(replies, [
			['inbox', { type: 'ack', timeout: null }],
			['inbox', { type: 'update', results: 'pending' }],
			['inbox', { type: 'response', results: 'done', error: null }],
		]);
	});

	await testContext.test('reports invalid JSON and replies with the subscription error instead of an ack', async () => {
		const app = createApp();
		await initialize(app);
		const error = new SyntaxError('Invalid JSON');
		const replies = [];
		app.nats.connection = {
			subscribe: () => [{
				subject: 'jobs.lookup',
				reply: 'inbox',
				json() {
					throw error;
				},
			}],
			publish: (subject, data) => replies.push(JSON.parse(data)),
		};

		const failed = once(app, 'nats.subscribe_message_error');
		app.nats.subscribe('lookup', assert.fail);
		assert.deepEqual(await failed, [{ subject: 'lookup', error }]);
		assert.equal(replies.length, 1);
		assert.equal(replies[0].type, 'response');
		assert.equal(replies[0].error.code, 'nats.subscribe_message_error');
	});

	await testContext.test('delivers request updates before the final callback and stops the reply iterator', async () => {
		const app = createApp();
		await initialize(app);
		const events = [];
		const replies = [
			{ type: 'ack' },
			{ type: 'update', results: 'pending' },
			{ type: 'response', results: 'done' },
		].map((data) => {
			return { json: () => data };
		});
		let stopped = false;
		replies.stop = () => {
			stopped = true;
		};
		app.nats.connection = {
			requestMany: () => replies,
		};

		const result = await new Promise((resolve, reject) => {
			const request = app.nats.request('lookup', { id: 42 }, (err, response) => {
				if (err) {
					return reject(err);
				}
				events.push('response');
				resolve(response);
			}, update => events.push(update));
			request.on('ack', () => events.push('ack'));
		});
		assert.equal(result, 'done');
		assert.deepEqual(events, ['ack', 'pending', 'response']);
		assert.equal(stopped, true);
	});

	await testContext.test('stops a reply iterator that arrives after the request times out', async () => {
		const app = createApp();
		await initialize(app);
		let deliver;
		app.nats.connection = {
			requestMany: () => new Promise((resolve) => {
				deliver = resolve;
			}),
		};

		const error = await new Promise((resolve) => {
			app.nats.request('lookup', {}, { maxWait: 10, timeout: 0 }, resolve);
		});
		assert.equal(error.code, 'nats.timeout');

		let stopped = false;
		deliver({
			stop() {
				stopped = true;
			},
		});
		await new Promise((resolve) => {
			setImmediate(resolve);
		});
		assert.equal(stopped, true);
	});
});
