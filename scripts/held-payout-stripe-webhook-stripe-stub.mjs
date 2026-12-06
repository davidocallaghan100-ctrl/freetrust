export default class StripeWebhookTestStub {
  constructor() {
    this.webhooks = {
      constructEvent(body) {
        return JSON.parse(body)
      },
    }
  }
}
