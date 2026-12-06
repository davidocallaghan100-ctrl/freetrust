export class NextRequest {}

export class NextResponse {
  constructor(payload, options = {}) {
    this.payload = payload
    this.status = options.status ?? 200
  }

  static json(payload, options) {
    return new NextResponse(payload, options)
  }

  async json() {
    return this.payload
  }
}
