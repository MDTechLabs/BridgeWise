import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { AppService } from './app.service';

import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

/**
 * Structured error payload returned by the quote/route endpoints.
 * Every failure mode (stale quote, malformed provider response,
 * unsupported asset, provider timeout) is mapped onto a stable code so
 * that clients and telemetry can reason about it without parsing prose.
 */
export interface QuoteErrorResponse {
  code:
    | 'STALE_QUOTE'
    | 'MALFORMED_PROVIDER_RESPONSE'
    | 'UNSUPPORTED_ASSET'
    | 'PROVIDER_TIMEOUT'
    | 'INVALID_REQUEST'
    | 'ROUTE_VALIDATION_FAILED';
  message: string;
  details?: Record<string, unknown>;
  retryable: boolean;
  timestamp: string;
}

export interface QuoteComparisonSnapshotRequest {
  /** Source chain identifier (EIP-155 chain id). */
  fromChainId: number;
  /** Destination chain identifier (EIP-155 chain id). */
  toChainId: number;
  /** Source asset identifier, e.g. `USDC` or a contract address. */
  fromAsset: string;
  /** Destination asset identifier, e.g. `USDC` or a contract address. */
  toAsset: string;
  /** Principal amount in the smallest unit of the source asset (string to avoid precision loss). */
  amount: string;
  /** Optional slippage tolerance in basis points. */
  slippageBps?: number;
  /** Optional snapshot label used for regression comparisons. */
  label?: string;
}

export interface QuoteComparisonSnapshot {
  snapshotId: string;
  label?: string;
  createdAt: string;
  routeIdentity: string;
  fromChainId: number;
  toChainId: number;
  fromAsset: string;
  toAsset: string;
  principal: string;
  fees: {
    bridgeFee: string;
    protocolFee: string;
    gasEstimate: string;
    total: string;
  };
  minimumReceived: string;
  slippageBps: number;
  validityWindow: {
    issuedAt: string;
    expiresAt: string;
  };
  providers: Array<{
    providerId: string;
    status: 'ok' | 'timeout' | 'malformed' | 'unsupported';
    quotedAmount?: string;
    latencyMs?: number;
  }>;
  routeValidation: RouteValidationStatus;
}

export interface RouteValidationStatus {
  valid: boolean;
  routeIdentity: string;
  checkedAt: string;
  hops: Array<{
    index: number;
    chainId: number;
    asset: string;
    supported: boolean;
    reason?: string;
  }>;
  errors: QuoteErrorResponse[];
}

@ApiTags('Health')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @ApiOperation({
    summary: 'Health check endpoint',
    description:
      'Returns a simple health check message indicating the API is operational',
  })
  @ApiResponse({
    status: 200,
    description: 'API is healthy and operational',
    example: 'Hello World!',
  })
  getHello(): string {
    return this.appService.getHello();
  }

  /**
   * Create a quote comparison snapshot for regression testing.
   *
   * The snapshot captures principal, fees, gas and minimum received amount
   * separately so that displayed estimates are explainable, and records the
   * validity window and per-provider outcomes (including bounded timeouts).
   */
  @Post('quotes/snapshots')
  @ApiOperation({
    summary: 'Create a quote comparison snapshot',
    description:
      'Fetches quotes from supported providers, validates every hop against the ' +
      'supported asset registry, and returns a regression-comparable snapshot. ' +
      'Provider timeouts are bounded and reported rather than silently falling back.',
  })
  @ApiBody({ type: Object })
  @ApiResponse({
    status: 201,
    description: 'Snapshot created successfully',
  })
  @ApiResponse({
    status: 400,
    description:
      'Invalid request, unsupported asset, malformed provider response, stale quote or provider timeout',
  })
  async createQuoteComparisonSnapshot(
    @Body() body: QuoteComparisonSnapshotRequest,
  ): Promise<QuoteComparisonSnapshot> {
    this.assertValidSnapshotRequest(body);

    try {
      const snapshot = await this.appService.createQuoteComparisonSnapshot({
        ...body,
        slippageBps: body.slippageBps ?? 50,
      });
      return snapshot;
    } catch (error) {
      throw this.toStructuredHttpException(error);
    }
  }

  /**
   * List previously captured quote comparison snapshots, optionally filtered
   * by label, for regression diffing.
   */
  @Get('quotes/snapshots')
  @ApiOperation({
    summary: 'List quote comparison snapshots',
    description:
      'Returns stored quote comparison snapshots used for regression testing.',
  })
  @ApiQuery({ name: 'label', required: false, type: String })
  @ApiResponse({
    status: 200,
    description: 'Snapshots returned successfully',
  })
  async listQuoteComparisonSnapshots(
    @Query('label') label?: string,
  ): Promise<QuoteComparisonSnapshot[]> {
    try {
      return await this.appService.listQuoteComparisonSnapshots(label);
    } catch (error) {
      throw this.toStructuredHttpException(error);
    }
  }

  /**
   * Retrieve a single quote comparison snapshot by id.
   */
  @Get('quotes/snapshots/:snapshotId')
  @ApiOperation({
    summary: 'Get a quote comparison snapshot',
    description: 'Returns a single stored quote comparison snapshot by id.',
  })
  @ApiParam({ name: 'snapshotId', type: String })
  @ApiResponse({
    status: 200,
    description: 'Snapshot returned successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Snapshot not found',
  })
  async getQuoteComparisonSnapshot(
    @Param('snapshotId') snapshotId: string,
  ): Promise<QuoteComparisonSnapshot> {
    try {
      const snapshot =
        await this.appService.getQuoteComparisonSnapshot(snapshotId);
      if (!snapshot) {
        throw new HttpException(
          {
            code: 'INVALID_REQUEST',
            message: `Quote comparison snapshot '${snapshotId}' was not found`,
            retryable: false,
            timestamp: new Date().toISOString(),
          } as QuoteErrorResponse,
          HttpStatus.NOT_FOUND,
        );
      }
      return snapshot;
    } catch (error) {
      throw this.toStructuredHttpException(error);
    }
  }

  /**
   * Validate a route against the supported asset registry, reporting per-hop
   * support status and any structured errors.
   */
  @Get('routes/validation')
  @ApiOperation({
    summary: 'Validate a route against the supported asset registry',
    description:
      'Validates every hop of a route against the supported chain/asset ' +
      'registry and returns a structured validation status.',
  })
  @ApiQuery({ name: 'fromChainId', required: true, type: Number })
  @ApiQuery({ name: 'toChainId', required: true, type: Number })
  @ApiQuery({ name: 'fromAsset', required: true, type: String })
  @ApiQuery({ name: 'toAsset', required: true, type: String })
  @ApiResponse({
    status: 200,
    description: 'Route validation status returned',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid request or unsupported asset',
  })
  async validateRoute(
    @Query('fromChainId') fromChainId: string,
    @Query('toChainId') toChainId: string,
    @Query('fromAsset') fromAsset: string,
    @Query('toAsset') toAsset: string,
  ): Promise<RouteValidationStatus> {
    const request: QuoteComparisonSnapshotRequest = {
      fromChainId: Number(fromChainId),
      toChainId: Number(toChainId),
      fromAsset,
      toAsset,
      amount: '0',
    };
    this.assertValidSnapshotRequest(request);

    try {
      return await this.appService.validateRoute(request);
    } catch (error) {
      throw this.toStructuredHttpException(error);
    }
  }

  private assertValidSnapshotRequest(
    body: QuoteComparisonSnapshotRequest,
  ): void {
    const errors: string[] = [];

    if (!body || typeof body !== 'object') {
      errors.push('Request body must be an object');
    } else {
      if (!Number.isInteger(body.fromChainId) || body.fromChainId <= 0) {
        errors.push('fromChainId must be a positive integer');
      }
      if (!Number.isInteger(body.toChainId) || body.toChainId <= 0) {
        errors.push('toChainId must be a positive integer');
      }
      if (!body.fromAsset || typeof body.fromAsset !== 'string') {
        errors.push('fromAsset must be a non-empty string');
      }
      if (!body.toAsset || typeof body.toAsset !== 'string') {
        errors.push('toAsset must be a non-empty string');
      }
      if (
        body.amount === undefined ||
        body.amount === null ||
        typeof body.amount !== 'string' ||
        !/^\d+$/.test(body.amount)
      ) {
        errors.push('amount must be a non-negative integer string');
      }
      if (
        body.slippageBps !== undefined &&
        (!Number.isInteger(body.slippageBps) ||
          body.slippageBps < 0 ||
          body.slippageBps > 10_000)
      ) {
        errors.push('slippageBps must be an integer between 0 and 10000');
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException({
        code: 'INVALID_REQUEST',
        message: errors.join('; '),
        details: { errors },
        retryable: false,
        timestamp: new Date().toISOString(),
      } as QuoteErrorResponse);
    }
  }

  private toStructuredHttpException(error: unknown): HttpException {
    if (error instanceof HttpException) {
      return error;
    }

    const structured = this.normalizeError(error);
    const status = this.statusForCode(structured.code);
    return new HttpException(structured, status);
  }

  private normalizeError(error: unknown): QuoteErrorResponse {
    const timestamp = new Date().toISOString();
    const raw = error as
      | {
          code?: string;
          message?: string;
          details?: Record<string, unknown>;
          retryable?: boolean;
        }
      | undefined;

    const code = this.mapErrorCode(raw?.code);
    return {
      code,
      message:
        raw?.message ??
        (error instanceof Error ? error.message : 'Unknown quote error'),
      details: raw?.details,
      retryable: raw?.retryable ?? code === 'PROVIDER_TIMEOUT',
      timestamp,
    };
  }

  private mapErrorCode(code?: string): QuoteErrorResponse['code'] {
    switch (code) {
      case 'STALE_QUOTE':
      case 'MALFORMED_PROVIDER_RESPONSE':
      case 'UNSUPPORTED_ASSET':
      case 'PROVIDER_TIMEOUT':
      case 'INVALID_REQUEST':
      case 'ROUTE_VALIDATION_FAILED':
        return code;
      default:
        return 'ROUTE_VALIDATION_FAILED';
    }
  }

  private statusForCode(code: QuoteErrorResponse['code']): number {
    switch (code) {
      case 'INVALID_REQUEST':
      case 'UNSUPPORTED_ASSET':
        return HttpStatus.BAD_REQUEST;
      case 'STALE_QUOTE':
        return HttpStatus.CONFLICT;
      case 'PROVIDER_TIMEOUT':
        return HttpStatus.GATEWAY_TIMEOUT;
      case 'MALFORMED_PROVIDER_RESPONSE':
        return HttpStatus.BAD_GATEWAY;
      case 'ROUTE_VALIDATION_FAILED':
      default:
        return HttpStatus.UNPROCESSABLE_ENTITY;
    }
  }
}